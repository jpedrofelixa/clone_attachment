const fs = require('fs-extra');
const path = require('upath');
const FormData = require('form-data');
const { Buffer } = require('safe-buffer');
const Url = require('url-parse');

const MODULES = new Set(['Tickets_description', 'Tickets_requested_items', 'Tickets_notes', 'Tickets_reply']);

exports = {
  onAppInstallHandler: function() {
    generateTargetUrl().then(function(url) {
      console.info('Webhook URL: ' + url);
      renderData();
    }).catch(function(error) {
      renderData({ status: 500, message: error.message });
    });
  },
  onExternalEventHandler: async function(args) {
    try {
      const data = args.data || {};
      validate(data);
      const source = Number(data.source_ticket_id);
      const target = Number(data.target_ticket_id);
      const domain = normalizeDomain(args.iparams.target_domain);
      const basicAuth = args.iparams.target_basic_auth;
      const sourceTicket = await apiJson('getTicket', source, 'ticket', domain);
      await apiJson('getTicket', target, 'ticket', domain);
      await runModule(data.module, sourceTicket, source, target, domain, basicAuth);
      console.info('Cópia de anexos concluída: ' + source + ' -> ' + target);
      return { success: true };
    } catch (error) {
      const failure = describeFailure(error);
      console.error('Falha na cópia de anexos: ' + failure.message);
      return { success: false, error: failure };
    }
  }
};

function describeFailure(error) {
  const failure = error || {};
  const status = Number(failure.status) || 500;
  const detail = failureDetails(failure);
  const message = detail.message || detail.description || JSON.stringify(detail.errors);
  return { status: status, message: 'HTTP ' + status + ': ' + (message || 'Falha na requisição ao Freshservice') };
}

function failureDetails(error) {
  if (error.response && typeof error.response === 'object') return error.response;
  if (typeof error.response !== 'string') return error;
  try { return JSON.parse(error.response) || {}; } catch { return { message: error.response.slice(0, 1500) }; }
}

function normalizeDomain(value) {
  const domain = String(value || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').replace(/\.freshservice\.com$/i, '').toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(domain)) throw new Error('Dom?nio Freshservice inv?lido');
  return domain;
}

function validate(data) {
  if (!MODULES.has(data.module)) throw new Error('module inválido');
  if (!validId(data.source_ticket_id)) throw new Error('source_ticket_id inválido');
  if (!validId(data.target_ticket_id)) throw new Error('target_ticket_id inválido');
  if (Number(data.source_ticket_id) === Number(data.target_ticket_id)) throw new Error('Origem e destino devem ser diferentes');
}

function validId(value) {
  return Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

async function runModule(moduleName, sourceTicket, source, target, domain, basicAuth) {
  if (moduleName === 'Tickets_description') {
    await copyDescription(sourceTicket, target, domain, basicAuth);
    return;
  }
  if (moduleName === 'Tickets_requested_items') {
    if (!/service request/i.test(sourceTicket.type || '')) throw new Error('Origem não é uma solicitação de serviço');
    const items = await prepareRequestedItems(source, target, domain);
    for (const item of items) await copyItemField(item, domain, basicAuth);
    return;
  }
  await copyFirstConversation(source, target, domain, basicAuth, moduleName);
}

async function apiJson(template, id, key, domain, extra) {
  const response = await $request.invokeTemplate(template, { context: { id: String(id), domain: domain, ...extra } });
  checkResponse(response, template);
  const data = JSON.parse(response.response);
  if (!Object.hasOwn(data, key)) throw new Error('Resposta inesperada de ' + template);
  return data[key];
}

function checkResponse(response, operation) {
  if (response.status < 200 || response.status >= 300) {
    throw new Error(operation + ' falhou: HTTP ' + response.status);
  }
}

async function apiList(template, id, key, domain) {
  const all = [];
  for (let page = 1; page <= 50; page++) {
    const batch = await apiJson(template, id, key, domain, { page: String(page) });
    if (!Array.isArray(batch)) throw new Error('Lista inválida de ' + template);
    all.push(...batch);
    if (batch.length < 100) return all;
  }
  throw new Error('Limite de paginação excedido em ' + template);
}

async function copyDescription(ticket, targetId, domain, basicAuth) {
  const attachments = ticket.attachments || [];
  if (!attachments.length) {
    const result = await $request.invokeTemplate('updateDescriptionText', {
      context: { domain: domain, id: String(targetId) }, body: JSON.stringify({ description: ticket.description || '' })
    });
    checkResponse(result, 'updateDescriptionText');
    return;
  }
  for (const attachment of attachments) {
    await withFile(attachment, domain, basicAuth, async function(ref) {
      const result = await $request.invokeTemplate('addTicketAttachment', {
        context: { domain: domain, id: String(targetId), ref: ref, description: ticket.description || '' }
      });
      checkResponse(result, 'addTicketAttachment');
    });
  }
  console.info('Anexos da descrição: ' + attachments.length);
}

async function copyFirstConversation(sourceId, targetId, domain, basicAuth, moduleName) {
  const conversations = await apiList('getConversations', sourceId, 'conversations', domain);
  const selected = conversations.filter(function(conversation) {
    return moduleName === 'Tickets_notes' ? conversation.source === 2 :
      conversation.source === 0 && conversation.incoming === false;
  })[0];
  if (!selected) throw new Error('Nota ou resposta [0] não encontrada');
  if (!(selected.attachments || []).length) {
    await copyConversationText(selected, targetId, moduleName, domain);
    return;
  }
  for (const attachment of selected.attachments || []) {
    await withFile(attachment, domain, basicAuth, async function(ref) {
      const template = moduleName === 'Tickets_notes' ? 'createNote' : 'createReply';
      const result = await $request.invokeTemplate(template, { context: { domain: domain,
        id: String(targetId), ref: ref,
        body: selected.body || '<p>Anexo copiado</p>',
        private: String(Boolean(selected.private))
      } });
      checkResponse(result, template);
    });
  }
}

async function copyConversationText(conversation, targetId, moduleName, domain) {
  const template = moduleName === 'Tickets_notes' ? 'createNoteText' : 'createReplyText';
  const body = { body: conversation.body || '<p></p>' };
  if (moduleName === 'Tickets_notes') body.private = Boolean(conversation.private);
  const result = await $request.invokeTemplate(template, {
    context: { domain: domain, id: String(targetId) }, body: JSON.stringify(body)
  });
  checkResponse(result, template);
}

async function prepareRequestedItems(sourceId, targetId, domain) {
  const sourceItems = await apiList('getRequestedItems', sourceId, 'requested_items', domain);
  const targetItems = await apiList('getRequestedItems', targetId, 'requested_items', domain);
  const plans = [];
  const usedTargets = new Set();
  for (const item of sourceItems) {
    if (!hasItemAttachments(item)) continue;
    const target = targetItems.find(function(candidate) {
      return itemKey(candidate) === itemKey(item) && !usedTargets.has(candidate.id);
    });
    if (!target) throw new Error('Item requisitado correspondente não encontrado: ' + itemKey(item));
    usedTargets.add(target.id);
    plans.push(...itemFieldPlans(item, target, targetId));
  }
  return plans;
}

function itemKey(item) {
  return String(item.item_id || item.service_item_id);
}

function isAttachment(value) {
  return Boolean(value && (value.attachment_url || value.canonical_path));
}

function hasItemAttachments(item) {
  if ((item.attachments || []).some(isAttachment)) return true;
  return Object.values(item.custom_fields || {}).some(function(value) {
    return Array.isArray(value) && value.some(isAttachment);
  });
}

function itemFieldPlans(source, target, ticketId) {
  const plans = [];
  for (const [field, attachments] of Object.entries(source.custom_fields || {})) {
    const plan = customFieldPlan(field, attachments, target, ticketId);
    if (plan) plans.push(plan);
  }
  const directPlan = directItemPlan(source, target, ticketId);
  if (directPlan) plans.push(directPlan);
  return plans;
}

function customFieldPlan(field, attachments, target, ticketId) {
  if (!Array.isArray(attachments) || !attachments.some(isAttachment)) return null;
  if (!/^[A-Za-z0-9_]+$/.test(field)) throw new Error('Nome de campo de anexo inválido');
  return { ticketId: ticketId, itemId: target.id, field: 'custom_fields[' + field + '][]',
    source: attachments.filter(isAttachment), existing: ((target.custom_fields || {})[field] || []).filter(isAttachment) };
}

function directItemPlan(source, target, ticketId) {
  if (!(source.attachments || []).some(isAttachment)) return null;
  return { ticketId: ticketId, itemId: target.id, field: 'attachments[]',
    source: source.attachments.filter(isAttachment), existing: (target.attachments || []).filter(isAttachment) };
}

async function copyItemField(plan, domain, basicAuth) {
  const form = new FormData();
  let size = 0;
  for (const attachment of [...plan.existing, ...plan.source]) {
    const bytes = await downloadBytes(attachment, domain, basicAuth);
    size += bytes.length;
    if (size > 40 * 1024 * 1024) throw new Error('Anexos do item excedem 40 MB');
    form.append(plan.field, bytes, { filename: safeName(attachment.name || attachment.filename) });
  }
  const url = 'https://' + domain + '.freshservice.com/api/v2/tickets/' +
    plan.ticketId + '/requested_items/' + plan.itemId;
  const result = await fetch(url, { method: 'PUT',
    headers: { Authorization: 'Basic ' + basicAuth, ...form.getHeaders() }, body: form.getBuffer() });
  if (!result.ok) throw new Error('Atualização do item falhou: HTTP ' + result.status);
}

async function withFile(attachment, domain, basicAuth, action) {
  const ref = await stageAttachment(attachment, domain, basicAuth);
  try {
    await action(ref);
  } finally {
    await $files.delete(ref);
  }
}

async function stageAttachment(attachment, domain, basicAuth) {
  const name = safeName(attachment.name || attachment.filename);
  const localPath = path.join($files.getSandboxedPath(), name);
  try {
    const bytes = await downloadBytes(attachment, domain, basicAuth);
    await fs.outputFile(localPath, bytes);
    const file = await $files.upload({ file: localPath });
    if (!file.id) throw new Error('Object Store não retornou ID');
    return file.id;
  } finally {
    await fs.remove(localPath).catch(console.error);
  }
}

function safeName(value) {
  const name = String(value || '').replace(/[^A-Za-z0-9._-]/g, '_');
  if (!name || name === '.' || name === '..') throw new Error('Nome de anexo inválido');
  return name;
}

function attachmentLocation(attachment, domain) {
  const raw = attachment.attachment_url || attachment.canonical_path;
  if (!raw) throw new Error('Anexo sem URL de download');
  const url = new Url(raw, 'https://' + domain + '.freshservice.com');
  if (url.protocol !== 'https:') throw new Error('URL de anexo não segura');
  if (!allowedAttachmentHost(url.hostname, domain)) throw new Error('Host de anexo não permitido');
  return url;
}

function allowedAttachmentHost(host, domain) {
  if (host === domain + '.freshservice.com') return true;
  if (host === 's3.amazonaws.com') return true;
  return host.endsWith('.freshgenie.com') || host.endsWith('.freshservice.com');
}

async function downloadBytes(attachment, domain, basicAuth) {
  const url = attachmentLocation(attachment, domain);
  const headers = {};
  if (url.hostname === domain + '.freshservice.com') {
    headers.Authorization = 'Basic ' + basicAuth;
  }
  const result = await fetch(url.toString(), { headers: headers });
  if (!result.ok) throw new Error('Download do anexo falhou: HTTP ' + result.status);
  const length = Number(result.headers.get('content-length') || 0);
  if (length > 40 * 1024 * 1024) throw new Error('Anexo excede 40 MB');
  const bytes = Buffer.from(await result.arrayBuffer());
  if (!bytes.length || bytes.length > 40 * 1024 * 1024) throw new Error('Tamanho de anexo inválido');
  return bytes;
}

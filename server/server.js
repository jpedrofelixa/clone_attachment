const FormData = require('form-data');
const { Buffer } = require('safe-buffer');
const Url = require('url-parse');

const MAX_BYTES = 40 * 1024 * 1024;
const DOWNLOAD_CONCURRENCY = 5;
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
    const secrets = [];
    try {
      const data = args.data || {};
      const iparams = args.iparams || {};
      secrets.push(iparams.target_basic_auth, data.target_api_key);
      validate(data);
      const source = Number(data.source_ticket_id);
      const target = Number(data.target_ticket_id);
      const sourceEnv = { domain: normalizeDomain(iparams.target_domain), auth: iparams.target_basic_auth };
      const targetEnv = resolveTargetEnv(data, sourceEnv);
      secrets.push(targetEnv.auth);
      if (source === target && sourceEnv.domain === targetEnv.domain) throw new Error('Origem e destino devem ser diferentes');
      const sourceTicket = await apiJson('getTicket', source, 'ticket', sourceEnv);
      const targetTicket = await apiJson('getTicket', target, 'ticket', targetEnv);
      await runModule(data.module, sourceTicket, targetTicket, source, target, sourceEnv, targetEnv);
      console.info('Cópia de anexos concluída: ' + source + ' -> ' + target);
      return { success: true };
    } catch (error) {
      const failure = describeFailure(error, secrets);
      console.error('Falha na cópia de anexos: ' + failure.message);
      return { success: false, error: failure };
    }
  }
};

function describeFailure(error, secrets) {
  const failure = error || {};
  const status = Number(failure.status) || 500;
  const detail = failureDetails(failure);
  const message = detail.message || detail.description || JSON.stringify(detail.errors);
  return { status: status,
    message: redact('HTTP ' + status + ': ' + (message || 'Falha na requisição ao Freshservice'), secrets) };
}

function redact(message, secrets) {
  return (secrets || []).reduce(function(text, secret) {
    const value = isBlank(secret) ? '' : String(secret).trim();
    return value.length < 8 ? text : text.split(value).join('***');
  }, String(message));
}

function failureDetails(error) {
  if (error.response && typeof error.response === 'object') return error.response;
  if (typeof error.response !== 'string') return error;
  try { return JSON.parse(error.response) || {}; } catch { return { message: error.response.slice(0, 1500) }; }
}

function normalizeDomain(value) {
  const domain = String(value || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').replace(/\.freshservice(\.com)?$/i, '').toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(domain)) throw new Error('Domínio Freshservice inválido');
  return domain;
}

function isBlank(value) {
  return value === null || value === undefined || String(value).trim() === '';
}

function resolveTargetEnv(data, sourceEnv) {
  return {
    domain: isBlank(data.target_domain) ? sourceEnv.domain : normalizeDomain(data.target_domain),
    auth: isBlank(data.target_api_key) ? sourceEnv.auth :
      Buffer.from(String(data.target_api_key).trim() + ':X').toString('base64')
  };
}

function validate(data) {
  if (!MODULES.has(data.module)) throw new Error('module inválido');
  if (!validId(data.source_ticket_id)) throw new Error('source_ticket_id inválido');
  if (!validId(data.target_ticket_id)) throw new Error('target_ticket_id inválido');
  for (const field of ['target_domain', 'target_api_key']) checkOptionalText(data, field);
}

function checkOptionalText(data, field) {
  if (!isBlank(data[field]) && typeof data[field] !== 'string') throw new Error(field + ' inválido');
}

function validId(value) {
  return Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

async function runModule(moduleName, sourceTicket, targetTicket, source, target, sourceEnv, targetEnv) {
  if (moduleName === 'Tickets_description') {
    await copyDescription(sourceTicket, targetTicket, target, sourceEnv, targetEnv);
    return;
  }
  if (moduleName === 'Tickets_requested_items') {
    if (!/service request/i.test(sourceTicket.type || '')) throw new Error('Origem não é uma solicitação de serviço');
    const items = await prepareRequestedItems(source, target, sourceEnv, targetEnv);
    for (const item of items) await copyItemField(item, sourceEnv, targetEnv);
    return;
  }
  await copyFirstConversation(source, target, sourceEnv, targetEnv, moduleName);
}

function envContext(env, id, extra) {
  return { id: String(id), domain: env.domain, auth: env.auth, ...extra };
}

async function apiJson(template, id, key, env, extra) {
  const response = await $request.invokeTemplate(template, { context: envContext(env, id, extra) });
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

async function apiList(template, id, key, env) {
  const all = [];
  for (let page = 1; page <= 50; page++) {
    const batch = await apiJson(template, id, key, env, { page: String(page) });
    if (!Array.isArray(batch)) throw new Error('Lista inválida de ' + template);
    all.push(...batch);
    if (batch.length < 100) return all;
  }
  throw new Error('Limite de paginação excedido em ' + template);
}

function hasDescription(ticket) {
  if (String(ticket.description_text || '').trim()) return true;
  return Boolean(String(ticket.description || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').trim());
}

async function copyDescription(ticket, targetTicket, targetId, sourceEnv, targetEnv) {
  const attachments = ticket.attachments || [];
  const keepDescription = hasDescription(targetTicket);
  if (!attachments.length) {
    await copyDescriptionText(ticket, targetId, targetEnv, keepDescription);
    return;
  }
  const description = keepDescription ? targetDescription(targetTicket) : ticket.description || '';
  const request = { env: targetEnv, method: 'PUT', path: String(targetId), field: 'attachments[]', operation: 'Atualização da descrição' };
  await sendForm(request, { description: description }, sourceFiles(attachments, sourceEnv));
  console.info('Anexos da descrição: ' + attachments.length + (keepDescription ? ' (descrição do destino preservada)' : ''));
}

function targetDescription(ticket) {
  return ticket.description || ticket.description_text;
}

async function copyDescriptionText(ticket, targetId, targetEnv, keepDescription) {
  if (keepDescription) {
    console.info('Destino já possui descrição e a origem não tem anexos: nada a copiar');
    return;
  }
  const result = await $request.invokeTemplate('updateDescriptionText', {
    context: envContext(targetEnv, targetId), body: JSON.stringify({ description: ticket.description || '' })
  });
  checkResponse(result, 'updateDescriptionText');
}

async function copyFirstConversation(sourceId, targetId, sourceEnv, targetEnv, moduleName) {
  const conversations = await apiList('getConversations', sourceId, 'conversations', sourceEnv);
  const selected = conversations.filter(function(conversation) {
    return moduleName === 'Tickets_notes' ? conversation.source === 2 :
      conversation.source === 0 && conversation.incoming === false;
  })[0];
  if (!selected) throw new Error('Nota ou resposta [0] não encontrada');
  if (!(selected.attachments || []).length) {
    await copyConversationText(selected, targetId, moduleName, targetEnv);
    return;
  }
  const request = conversationRequest(selected, targetId, moduleName, targetEnv);
  await sendForm(request, request.fields, sourceFiles(selected.attachments, sourceEnv));
}

function sourceFiles(attachments, env) {
  return attachments.map(function(attachment) { return { attachment: attachment, env: env }; });
}

function conversationRequest(conversation, targetId, moduleName, targetEnv) {
  const request = { env: targetEnv, method: 'POST', field: 'attachments[]' };
  const body = conversation.body || '<p>Anexo copiado</p>';
  if (moduleName === 'Tickets_notes') {
    return { ...request, path: targetId + '/notes', operation: 'Criação da nota',
      fields: { body: body, private: String(Boolean(conversation.private)) } };
  }
  return { ...request, path: targetId + '/reply', operation: 'Criação da resposta', fields: { body: body } };
}

async function copyConversationText(conversation, targetId, moduleName, targetEnv) {
  const template = moduleName === 'Tickets_notes' ? 'createNoteText' : 'createReplyText';
  const body = { body: conversation.body || '<p></p>' };
  if (moduleName === 'Tickets_notes') body.private = Boolean(conversation.private);
  const result = await $request.invokeTemplate(template, {
    context: envContext(targetEnv, targetId), body: JSON.stringify(body)
  });
  checkResponse(result, template);
}

async function prepareRequestedItems(sourceId, targetId, sourceEnv, targetEnv) {
  const sourceItems = (await apiList('getRequestedItems', sourceId, 'requested_items', sourceEnv)).filter(hasItemAttachments);
  if (!sourceItems.length) return [];
  const targetItems = await apiList('getRequestedItems', targetId, 'requested_items', targetEnv);
  if (!targetItems.length) throw new Error('Ticket de destino não possui item requisitado');
  const targets = assignTargetItems(sourceItems, targetItems);
  const plans = new Map();
  sourceItems.forEach(function(item, index) {
    for (const plan of itemFieldPlans(item, targets[index], targetId)) mergePlan(plans, plan);
  });
  return [...plans.values()];
}

function assignTargetItems(sourceItems, targetItems) {
  const used = new Set();
  const unused = function(candidate) { return !used.has(candidate.id); };
  const targets = sourceItems.map(function(item) {
    const match = targetItems.find(function(candidate) {
      return unused(candidate) && itemKey(candidate) === itemKey(item);
    });
    if (match) used.add(match.id);
    return match;
  });
  return targets.map(function(match) {
    if (match) return match;
    const fallback = targetItems.find(unused) || targetItems[0];
    used.add(fallback.id);
    return fallback;
  });
}

function mergePlan(plans, plan) {
  const key = plan.itemId + '|' + plan.field;
  const current = plans.get(key);
  if (current) current.source.push(...plan.source);
  else plans.set(key, plan);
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
  const directPlan = directItemPlan(source.attachments, target, ticketId);
  if (directPlan) plans.push(directPlan);
  return plans;
}

function customFieldPlan(field, attachments, target, ticketId) {
  if (!Array.isArray(attachments) || !attachments.some(isAttachment)) return null;
  if (!/^[A-Za-z0-9_]+$/.test(field)) throw new Error('Nome de campo de anexo inválido');
  const targetFields = target.custom_fields || {};
  if (!Object.hasOwn(targetFields, field)) return directItemPlan(attachments, target, ticketId);
  const existing = Array.isArray(targetFields[field]) ? targetFields[field].filter(isAttachment) : [];
  return { ticketId: ticketId, itemId: target.id, field: 'custom_fields[' + field + '][]',
    source: attachments.filter(isAttachment), existing: existing };
}

function directItemPlan(attachments, target, ticketId) {
  if (!(attachments || []).some(isAttachment)) return null;
  return { ticketId: ticketId, itemId: target.id, field: 'attachments[]',
    source: attachments.filter(isAttachment), existing: (target.attachments || []).filter(isAttachment) };
}

async function copyItemField(plan, sourceEnv, targetEnv) {
  const files = sourceFiles(plan.existing, targetEnv).concat(sourceFiles(plan.source, sourceEnv));
  await sendForm({ env: targetEnv, method: 'PUT', path: plan.ticketId + '/requested_items/' + plan.itemId,
    field: plan.field, operation: 'Atualização do item' }, {}, files);
}

async function sendForm(request, fields, files) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    if (!isBlank(value)) form.append(name, String(value));
  }
  const downloads = await downloadAll(files);
  let size = 0;
  downloads.forEach(function(bytes, index) {
    size += bytes.length;
    if (size > MAX_BYTES) throw new Error('Anexos de um mesmo envio excedem 40 MB');
    const attachment = files[index].attachment;
    form.append(request.field, bytes, { filename: safeName(attachment.name || attachment.filename) });
  });
  const url = 'https://' + request.env.domain + '.freshservice.com/api/v2/tickets/' + request.path;
  const result = await fetch(url, { method: request.method,
    headers: { Authorization: 'Basic ' + request.env.auth, ...form.getHeaders() }, body: form.getBuffer() });
  if (!result.ok) throw await requestFailure(request.operation, result);
}

async function downloadAll(files) {
  const results = new Array(files.length);
  let next = 0;
  const worker = async function() {
    while (next < files.length) {
      const index = next++;
      results[index] = await downloadBytes(files[index].attachment, files[index].env);
    }
  };
  await Promise.all(Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, files.length) }, worker));
  return results;
}

async function requestFailure(operation, result) {
  const detail = typeof result.text === 'function' ? String(await result.text().catch(function() { return ''; })) : '';
  const error = new Error(operation + ' falhou' + (detail ? ': ' + detail.slice(0, 500) : ''));
  error.status = result.status;
  return error;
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

async function downloadBytes(attachment, env) {
  const url = attachmentLocation(attachment, env.domain);
  const headers = {};
  if (url.hostname === env.domain + '.freshservice.com') {
    headers.Authorization = 'Basic ' + env.auth;
  }
  const result = await fetch(url.toString(), { headers: headers });
  if (!result.ok) throw new Error('Download do anexo falhou: HTTP ' + result.status);
  const length = Number(result.headers.get('content-length') || 0);
  if (length > MAX_BYTES) throw new Error('Anexo excede 40 MB');
  const bytes = Buffer.from(await result.arrayBuffer());
  if (!bytes.length || bytes.length > MAX_BYTES) throw new Error('Tamanho de anexo inválido');
  return bytes;
}

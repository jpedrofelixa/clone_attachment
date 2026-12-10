const vm = require('vm');
const nodeFs = require('fs');

global.renderData = vi.fn();
global.generateTargetUrl = vi.fn().mockResolvedValue('https://example.test/webhook');
global.$request = { invokeTemplate: vi.fn() };
global.fetch = vi.fn();

const context = { exports: {}, require: require, console: console, fetch: global.fetch,
  renderData: global.renderData, generateTargetUrl: global.generateTargetUrl,
  $request: global.$request };
vm.runInNewContext(nodeFs.readFileSync('server/server.js', 'utf8'), context);
const server = context.exports;

const IPARAMS = { target_domain: 'example', target_basic_auth: 'auth' };
const TARGET_KEY = 'CHAVE-DESTINO-12345';
const TARGET_AUTH = Buffer.from(TARGET_KEY + ':X').toString('base64');

function attachment(name) {
  return { name: name, attachment_url: 'https://s3.amazonaws.com/test/' + name };
}

function mockApi(tickets, lists) {
  $request.invokeTemplate.mockImplementation(function(template, options) {
    const id = options.context.id;
    if (template === 'getTicket') return Promise.resolve({ response: JSON.stringify({ ticket: tickets[id] }) });
    if (template === 'getRequestedItems') return Promise.resolve({ response: JSON.stringify({ requested_items: (lists || {})[id] || [] }) });
    if (template === 'getConversations') return Promise.resolve({ response: JSON.stringify({ conversations: (lists || {})[id] || [] }) });
    return Promise.resolve({ status: 200, response: '{}' });
  });
}

function run(module, extra, iparams) {
  return server.onExternalEventHandler({
    data: { module: module, source_ticket_id: 1, target_ticket_id: 2, ...extra },
    iparams: iparams || IPARAMS
  });
}

function callsOf(template) {
  return $request.invokeTemplate.mock.calls.filter(function(call) { return call[0] === template; });
}

function sent(method) {
  return fetch.mock.calls.filter(function(call) { return call[1]?.method === method; });
}

function puts() {
  return sent('PUT');
}

function field(call, name) {
  const parts = call[1].body.toString().split('; name="' + name + '"\r\n\r\n');
  return parts.length < 2 ? undefined : parts[1].split('\r\n--')[0];
}

describe('cópia de anexos', function() {
  test('templates só usam substituição simples de contexto, sem expressão JS nem multipart', function() {
    const raw = nodeFs.readFileSync('config/requests.json', 'utf8');
    const tags = raw.match(/<%[\s\S]*?%>/g);
    expect(tags.length).toBeGreaterThan(0);
    for (const tag of tags) expect(tag).toMatch(/^<%= context\.[a-z_]+ %>$/);
    expect(raw).not.toContain('formData');
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(['createNoteText', 'createReplyText', 'getConversations',
      'getRequestedItems', 'getTicket', 'updateDescriptionText']);
  });

  test('código e manifest não dependem mais de $files, fs-extra ou upath', function() {
    const source = nodeFs.readFileSync('server/server.js', 'utf8');
    const manifest = JSON.parse(nodeFs.readFileSync('manifest.json', 'utf8'));
    const used = source.match(/require\('([^']+)'\)/g).map(function(item) { return item.slice(9, -2); }).sort();
    expect(source).not.toContain('$files');
    expect(Object.keys(manifest.dependencies).sort()).toEqual(used);
    expect(Object.keys(JSON.parse(nodeFs.readFileSync('package.json', 'utf8')).dependencies).sort()).toEqual(used);
  });

  test('templates usam a credencial do contexto e estão declarados no manifest', function() {
    const raw = nodeFs.readFileSync('config/requests.json', 'utf8');
    const templates = JSON.parse(raw);
    const declared = JSON.parse(nodeFs.readFileSync('manifest.json', 'utf8')).modules.common.requests;
    expect(raw).not.toContain('iparam');
    expect(Object.keys(declared).sort()).toEqual(Object.keys(templates).sort());
    for (const name of Object.keys(templates)) {
      expect(templates[name].schema.headers.Authorization).toBe('Basic <%= context.auth %>');
      expect(templates[name].schema.host).toBe('<%= context.domain %>.freshservice.com');
    }
  });

  test('normalizes account URLs and rejects unrelated domains', function() {
    for (const domain of ['example', 'example.freshservice', 'example.freshservice.com', 'https://example.freshservice.com/']) {
      expect(context.normalizeDomain(domain)).toBe('example');
    }
    expect(function() { context.normalizeDomain('example.com'); }).toThrow();
  });

  beforeEach(function() {
    vi.clearAllMocks();
    fetch.mockResolvedValue({ ok: true, status: 200, headers: { get: function() { return '4'; } },
      arrayBuffer: function() { return Promise.resolve(Uint8Array.from([137, 80, 78, 71]).buffer); } });
  });

  test('carrega no contexto isolado do FDK sem módulos internos declarados', function() {
    const source = nodeFs.readFileSync('server/server.js', 'utf8');
    const sandbox = { exports: {}, require: require, fetch: fetch, console: console };
    vm.runInNewContext(source, sandbox);
    expect(typeof sandbox.exports.onExternalEventHandler).toBe('function');
  });

  test('exige dois tickets distintos no mesmo ambiente', async function() {
    const error = vi.spyOn(console, 'error').mockImplementation(function() {});
    for (const extra of [{}, { target_domain: null }, { target_domain: 'https://EXAMPLE.freshservice.com/' }]) {
      const result = await run('Tickets_description', { target_ticket_id: 1, ...extra });
      expect(result.error.message).toContain('diferentes');
    }
    expect(renderData).not.toHaveBeenCalled();
    expect($request.invokeTemplate).not.toHaveBeenCalled();
    error.mockRestore();
  });

  test('aceita IDs iguais quando o domínio de destino é outro', async function() {
    mockApi({ 1: { type: 'Incident', description: '<p>Original</p>', attachments: [] } });
    const result = await run('Tickets_description', { target_ticket_id: 1, target_domain: 'destino', target_api_key: TARGET_KEY });
    expect(result).toEqual({ success: true });
    expect(callsOf('getTicket').map(function(call) { return call[1].context.domain; })).toEqual(['example', 'destino']);
  });

  test('rejeita domínio de destino fora de freshservice.com', async function() {
    const error = vi.spyOn(console, 'error').mockImplementation(function() {});
    const result = await run('Tickets_notes', { target_domain: 'destino.example.com' });
    expect(result.success).toBe(false);
    expect(result.error.message).toContain('Domínio Freshservice inválido');
    expect($request.invokeTemplate).not.toHaveBeenCalled();
    error.mockRestore();
  });

  test('retorna erro estruturado do FDK sem rejeição não tratada', async function() {
    const log = vi.spyOn(console, 'error').mockImplementation(function() {});
    $request.invokeTemplate.mockRejectedValueOnce({ status: 401, response: '{"description":"Authentication failed"}' });
    const result = await run('Tickets_notes');
    expect(result).toEqual({ success: false, error: { status: 401, message: 'HTTP 401: Authentication failed' } });
    expect(renderData).not.toHaveBeenCalled();
    log.mockRestore();
  });

  test('destino sem descrição: copia descrição e todos os anexos em um único PUT', async function() {
    mockApi({
      1: { type: 'Incident', description: '<p>Descrição</p>', attachments: [attachment('a.png'), attachment('b.png')] },
      2: { type: 'Incident', description: '<p><br></p>', description_text: '  ', attachments: [] }
    });
    await run('Tickets_description');
    const updates = puts();
    expect(updates).toHaveLength(1);
    expect(updates[0][0]).toBe('https://example.freshservice.com/api/v2/tickets/2');
    expect(updates[0][1].headers.Authorization).toBe('Basic auth');
    expect(updates[0][1].headers['content-type']).toContain('multipart/form-data; boundary=');
    expect(field(updates[0], 'description')).toBe('<p>Descrição</p>');
    expect(updates[0][1].body.toString().match(/name="attachments\[\]"; filename="[^"]+"/g)).toEqual([
      'name="attachments[]"; filename="a.png"', 'name="attachments[]"; filename="b.png"']);
    expect(updates[0][1].body.toString().match(/; name="description"/g)).toHaveLength(1);
    expect(callsOf('getTicket')).toHaveLength(2);
    expect($request.invokeTemplate).toHaveBeenCalledTimes(2);
  });

  test('destino com descrição: um único PUT com a descrição do destino e todos os anexos', async function() {
    mockApi({
      1: { type: 'Incident', description: '<p>Origem</p>', attachments: [attachment('a.png'), attachment('b.png')] },
      2: { type: 'Incident', description: '<p>Já existe</p>', description_text: 'Já existe', attachments: [] }
    });
    const result = await run('Tickets_description');
    expect(result).toEqual({ success: true });
    const updates = puts();
    expect(updates).toHaveLength(1);
    expect(updates[0][0]).toBe('https://example.freshservice.com/api/v2/tickets/2');
    expect(field(updates[0], 'description')).toBe('<p>Já existe</p>');
    expect(updates[0][1].body.toString().match(/name="attachments\[\]"/g)).toHaveLength(2);
    expect($request.invokeTemplate).toHaveBeenCalledTimes(2);
  });

  test('destino com descrição só em HTML também é preservado', async function() {
    mockApi({
      1: { type: 'Incident', description: '<p>Origem</p>', attachments: [attachment('a.png')] },
      2: { type: 'Incident', description: '<div>Texto</div>', attachments: [] }
    });
    await run('Tickets_description');
    const updates = puts();
    expect(updates).toHaveLength(1);
    expect(field(updates[0], 'description')).toBe('<div>Texto</div>');
  });

  test('destino com descrição e origem sem anexos: nenhuma escrita', async function() {
    const info = vi.spyOn(console, 'info').mockImplementation(function() {});
    mockApi({
      1: { type: 'Incident', description: '<p>Origem</p>', attachments: [] },
      2: { type: 'Incident', description: '<p>Já existe</p>', description_text: 'Já existe', attachments: [] }
    });
    const result = await run('Tickets_description');
    expect(result).toEqual({ success: true });
    expect($request.invokeTemplate.mock.calls.map(function(call) { return call[0]; })).toEqual(['getTicket', 'getTicket']);
    expect(fetch).not.toHaveBeenCalled();
    expect(info.mock.calls.some(function(call) { return String(call[0]).includes('nada a copiar'); })).toBe(true);
    info.mockRestore();
  });

  test('copia o conteúdo da descrição sem anexos quando o destino está vazio', async function() {
    mockApi({
      1: { type: 'Incident', description: '<p>Original</p>', attachments: [] },
      2: { type: 'Incident', description: '', description_text: '', attachments: [] }
    });
    await run('Tickets_description');
    const update = callsOf('updateDescriptionText')[0];
    expect(JSON.parse(update[1].body).description).toBe('<p>Original</p>');
    expect(update[1].context).toEqual({ id: '2', domain: 'example', auth: 'auth' });
  });

  test('pega apenas a primeira nota e envia todos os anexos dela em uma única nota', async function() {
    const ticket = { type: 'Incident', attachments: [] };
    mockApi({ 1: ticket, 2: ticket }, { 1: [
      { source: 2, body: '<p>Primeira</p>', attachments: [attachment('a.png'), attachment('b.png')] },
      { source: 2, body: '<p>Segunda</p>', attachments: [attachment('c.png')] }
    ] });
    await run('Tickets_notes');
    const notes = sent('POST');
    expect(notes).toHaveLength(1);
    expect(notes[0][0]).toBe('https://example.freshservice.com/api/v2/tickets/2/notes');
    expect(field(notes[0], 'body')).toBe('<p>Primeira</p>');
    expect(field(notes[0], 'private')).toBe('false');
    const body = notes[0][1].body.toString();
    expect(body.match(/; name="body"/g)).toHaveLength(1);
    expect(body.match(/name="attachments\[\]"; filename="[^"]+"/g)).toEqual([
      'name="attachments[]"; filename="a.png"', 'name="attachments[]"; filename="b.png"']);
    expect(body).not.toContain('c.png');
    expect(callsOf('createNoteText')).toHaveLength(0);
  });

  test('nota e resposta com anexo preservam HTML com aspas, quebras de linha e barras', async function() {
    const html = '<div class="note">Line 1\nLine 2 \\ end <%= x %></div>';
    const ticket = { type: 'Incident', attachments: [] };
    mockApi({ 1: ticket, 2: ticket }, { 1: [
      { source: 2, private: true, body: html, attachments: [attachment('a.png')] },
      { source: 0, incoming: false, body: html, attachments: [attachment('b.png')] }
    ] });
    await run('Tickets_notes');
    await run('Tickets_reply', { target_domain: 'destino', target_api_key: TARGET_KEY });
    const posts = sent('POST');
    expect(posts.map(function(call) { return call[0]; })).toEqual([
      'https://example.freshservice.com/api/v2/tickets/2/notes',
      'https://destino.freshservice.com/api/v2/tickets/2/reply']);
    expect(field(posts[0], 'body')).toBe(html);
    expect(field(posts[0], 'private')).toBe('true');
    expect(field(posts[1], 'body')).toBe(html);
    expect(field(posts[1], 'private')).toBeUndefined();
    expect(posts[1][1].headers.Authorization).toBe('Basic ' + TARGET_AUTH);
    expect(posts[1][1].body.toString()).toContain('name="attachments[]"; filename="b.png"');
  });

  test('uma única resposta com todos os anexos da primeira resposta', async function() {
    const ticket = { type: 'Incident', attachments: [] };
    mockApi({ 1: ticket, 2: ticket }, { 1: [
      { source: 0, incoming: false, body: '<p>Resposta</p>', attachments: [attachment('a.png'), attachment('b.png'), attachment('c.png')] }
    ] });
    await run('Tickets_reply');
    const replies = sent('POST');
    expect(replies).toHaveLength(1);
    expect(replies[0][0]).toBe('https://example.freshservice.com/api/v2/tickets/2/reply');
    expect(replies[0][1].body.toString().match(/name="attachments\[\]"/g)).toHaveLength(3);
    expect(field(replies[0], 'body')).toBe('<p>Resposta</p>');
  });

  test('soma dos anexos de um envio acima de 40 MB gera erro claro e nenhum envio', async function() {
    const error = vi.spyOn(console, 'error').mockImplementation(function() {});
    const big = new ArrayBuffer(21 * 1024 * 1024);
    fetch.mockResolvedValue({ ok: true, status: 200, headers: { get: function() { return null; } },
      arrayBuffer: function() { return Promise.resolve(big); } });
    const ticket = { type: 'Incident', attachments: [] };
    mockApi({ 1: ticket, 2: ticket }, { 1: [
      { source: 2, body: '<p>Nota</p>', attachments: [attachment('a.bin'), attachment('b.bin')] }
    ] });
    const result = await run('Tickets_notes');
    expect(result.success).toBe(false);
    expect(result.error.message).toContain('Anexos de um mesmo envio excedem 40 MB');
    expect(sent('POST')).toHaveLength(0);
    error.mockRestore();
  });

  test('falha do envio direto devolve o status HTTP e mascara a credencial', async function() {
    const error = vi.spyOn(console, 'error').mockImplementation(function() {});
    const ticket = { type: 'Incident', attachments: [] };
    mockApi({ 1: ticket, 2: ticket }, { 1: [{ source: 2, body: '<p>Nota</p>', attachments: [attachment('a.png')] }] });
    fetch.mockImplementation(function(url, options) {
      if (options.method !== 'POST') return Promise.resolve({ ok: true, status: 200, headers: { get: function() { return '4'; } },
        arrayBuffer: function() { return Promise.resolve(Uint8Array.from([1, 2, 3, 4]).buffer); } });
      return Promise.resolve({ ok: false, status: 422, text: function() { return Promise.resolve('{"description":"Validation failed ' + TARGET_AUTH + '"}'); } });
    });
    const result = await run('Tickets_notes', { target_domain: 'destino', target_api_key: TARGET_KEY });
    expect(result.success).toBe(false);
    expect(result.error.status).toBe(422);
    expect(result.error.message).toContain('HTTP 422: Criação da nota falhou');
    expect(result.error.message).toContain('Validation failed');
    expect(JSON.stringify(result) + JSON.stringify(error.mock.calls)).not.toContain(TARGET_AUTH);
    error.mockRestore();
  });

  test('copia o conteúdo da primeira nota mesmo sem anexos', async function() {
    const ticket = { type: 'Incident', attachments: [] };
    mockApi({ 1: ticket, 2: ticket }, { 1: [
      { source: 2, private: true, body: '<p>Primeira</p>', attachments: [] },
      { source: 2, body: '<p>Segunda</p>', attachments: [] }
    ] });
    await run('Tickets_notes');
    expect(JSON.parse(callsOf('createNoteText')[0][1].body)).toEqual({ body: '<p>Primeira</p>', private: true });
  });

  test('seleciona a primeira resposta, ignorando notas e respostas seguintes', async function() {
    const ticket = { type: 'Incident', attachments: [] };
    mockApi({ 1: ticket, 2: ticket }, { 1: [
      { source: 2, body: 'Nota' },
      { source: 0, incoming: false, body: 'Resposta 1' },
      { source: 0, incoming: false, body: 'Resposta 2' }
    ] });
    await run('Tickets_reply');
    expect(JSON.parse(callsOf('createReplyText')[0][1].body).body).toBe('Resposta 1');
  });

  test('envia vários anexos de item requisitado em um único multipart', async function() {
    const ticket = { type: 'Service Request', attachments: [] };
    mockApi({ 1: ticket, 2: ticket }, {
      1: [{ id: 11, item_id: 7, custom_fields: { documents: [attachment('one.pdf'), attachment('two.pdf')] } }],
      2: [{ id: 22, item_id: 7, custom_fields: { documents: [attachment('old.pdf')] } }]
    });
    await run('Tickets_requested_items');
    const put = puts();
    expect(put).toHaveLength(1);
    expect(put[0][1].body.toString().match(/name="custom_fields\[documents\]\[\]"/g)).toHaveLength(3);
    expect(put[0][0]).toBe('https://example.freshservice.com/api/v2/tickets/2/requested_items/22');
  });

  test('item de destino com catálogo diferente recebe os anexos mesmo assim', async function() {
    const ticket = { type: 'Service Request', attachments: [] };
    mockApi({ 1: ticket, 2: ticket }, {
      1: [{ id: 11, item_id: 7, custom_fields: { documents: [attachment('one.pdf')], texto: 'abc' } }],
      2: [{ id: 22, item_id: 99, custom_fields: { outro_campo: null }, attachments: [attachment('old.pdf')] }]
    });
    const result = await run('Tickets_requested_items');
    expect(result).toEqual({ success: true });
    const put = puts();
    expect(put).toHaveLength(1);
    expect(put[0][0]).toContain('/tickets/2/requested_items/22');
    const body = put[0][1].body.toString();
    expect(body.match(/name="attachments\[\]"/g)).toHaveLength(2);
    expect(body.match(/; name="/g)).toHaveLength(2);
    expect(body).toContain('filename="old.pdf"');
    expect(body).toContain('filename="one.pdf"');
  });

  test('catálogo diferente com o mesmo campo personalizado usa o campo do destino', async function() {
    const ticket = { type: 'Service Request', attachments: [] };
    mockApi({ 1: ticket, 2: ticket }, {
      1: [{ id: 11, item_id: 7, custom_fields: { documents: [attachment('one.pdf')] } }],
      2: [{ id: 22, item_id: 99, custom_fields: { documents: null } }]
    });
    await run('Tickets_requested_items');
    const put = puts();
    expect(put).toHaveLength(1);
    expect(put[0][1].body.toString().match(/name="custom_fields\[documents\]\[\]"/g)).toHaveLength(1);
  });

  test('prefere o mesmo catálogo e agrupa planos do mesmo item e campo em um único PUT', async function() {
    const ticket = { type: 'Service Request', attachments: [] };
    mockApi({ 1: ticket, 2: ticket }, {
      1: [
        { id: 11, item_id: 5, custom_fields: { anexo_a: [attachment('a.pdf')] } },
        { id: 12, item_id: 7, custom_fields: { anexo_b: [attachment('b.pdf')] }, attachments: [attachment('c.pdf')] },
        { id: 13, item_id: 8, custom_fields: {} }
      ],
      2: [{ id: 22, item_id: 7, custom_fields: {}, attachments: [attachment('old.pdf')] }]
    });
    await run('Tickets_requested_items');
    const put = puts();
    expect(put).toHaveLength(1);
    expect(put[0][0]).toContain('/requested_items/22');
    const body = put[0][1].body.toString();
    expect(body.match(/name="attachments\[\]"/g)).toHaveLength(4);
    expect(body.match(/filename="old\.pdf"/g)).toHaveLength(1);
  });

  test('distribui itens sem catálogo correspondente nos itens de destino ainda não usados', async function() {
    const ticket = { type: 'Service Request', attachments: [] };
    mockApi({ 1: ticket, 2: ticket }, {
      1: [
        { id: 11, item_id: 5, attachments: [attachment('a.pdf')] },
        { id: 12, item_id: 7, attachments: [attachment('b.pdf')] }
      ],
      2: [{ id: 21, item_id: 7 }, { id: 22, item_id: 9 }]
    });
    await run('Tickets_requested_items');
    const targets = puts().map(function(call) { return call[0].split('/').pop() + ':' + call[1].body.toString().match(/filename="([^"]+)"/)[1]; });
    expect(targets.sort()).toEqual(['21:b.pdf', '22:a.pdf']);
  });

  test('erro claro quando o destino não tem item requisitado', async function() {
    const error = vi.spyOn(console, 'error').mockImplementation(function() {});
    const ticket = { type: 'Service Request', attachments: [] };
    mockApi({ 1: ticket, 2: ticket }, { 1: [{ id: 11, item_id: 7, attachments: [attachment('a.pdf')] }], 2: [] });
    const result = await run('Tickets_requested_items');
    expect(result.success).toBe(false);
    expect(result.error.message).toContain('Ticket de destino não possui item requisitado');
    expect(puts()).toHaveLength(0);
    error.mockRestore();
  });

  test('exige que a origem seja solicitação de serviço', async function() {
    const error = vi.spyOn(console, 'error').mockImplementation(function() {});
    const ticket = { type: 'Incident', attachments: [] };
    mockApi({ 1: ticket, 2: ticket });
    const result = await run('Tickets_requested_items');
    expect(result.error.message).toContain('solicitação de serviço');
    error.mockRestore();
  });

  test('payload com target_domain e target_api_key: destino usa o payload e origem usa os iparams', async function() {
    const info = vi.spyOn(console, 'info').mockImplementation(function() {});
    const error = vi.spyOn(console, 'error').mockImplementation(function() {});
    mockApi({
      1: { type: 'Incident', description: '<p>Origem</p>', attachments: [
        { name: 'a.png', attachment_url: 'https://origem.freshservice.com/helpdesk/attachments/1' }] },
      2: { type: 'Incident', description: '', attachments: [] }
    });
    const result = await run('Tickets_description',
      { target_domain: 'https://Destino.freshservice.com/', target_api_key: TARGET_KEY },
      { target_domain: 'origem', target_basic_auth: 'auth-origem' });
    expect(result).toEqual({ success: true });
    const tickets = callsOf('getTicket');
    expect(tickets[0][1].context).toEqual({ id: '1', domain: 'origem', auth: 'auth-origem' });
    expect(tickets[1][1].context).toEqual({ id: '2', domain: 'destino', auth: TARGET_AUTH });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][0]).toBe('https://origem.freshservice.com/helpdesk/attachments/1');
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe('Basic auth-origem');
    expect(fetch.mock.calls[1][0]).toBe('https://destino.freshservice.com/api/v2/tickets/2');
    expect(fetch.mock.calls[1][1].method).toBe('PUT');
    expect(fetch.mock.calls[1][1].headers.Authorization).toBe('Basic ' + TARGET_AUTH);
    expect(field(fetch.mock.calls[1], 'description')).toBe('<p>Origem</p>');
    const logged = JSON.stringify(info.mock.calls.concat(error.mock.calls));
    expect(logged).not.toContain(TARGET_KEY);
    expect(logged).not.toContain(TARGET_AUTH);
    info.mockRestore();
    error.mockRestore();
  });

  test('itens requisitados entre ambientes: PUT e anexos existentes no destino, download na origem', async function() {
    const ticket = { type: 'Service Request', attachments: [] };
    $request.invokeTemplate.mockImplementation(function(template, options) {
      if (template === 'getTicket') return Promise.resolve({ response: JSON.stringify({ ticket: ticket }) });
      const items = options.context.domain === 'origem' ?
        [{ id: 11, item_id: 7, custom_fields: { documents: [{ name: 'new.pdf', attachment_url: 'https://origem.freshservice.com/att/new' }] } }] :
        [{ id: 22, item_id: 30, custom_fields: { documents: [{ name: 'old.pdf', attachment_url: 'https://destino.freshservice.com/att/old' }] } }];
      return Promise.resolve({ response: JSON.stringify({ requested_items: items }) });
    });
    await run('Tickets_requested_items', { target_ticket_id: 1, target_domain: 'destino', target_api_key: TARGET_KEY },
      { target_domain: 'origem', target_basic_auth: 'auth-origem' });
    const lists = callsOf('getRequestedItems');
    expect(lists[0][1].context).toMatchObject({ id: '1', domain: 'origem', auth: 'auth-origem' });
    expect(lists[1][1].context).toMatchObject({ id: '1', domain: 'destino', auth: TARGET_AUTH });
    const byUrl = Object.fromEntries(fetch.mock.calls.map(function(call) { return [call[0], call[1]]; }));
    expect(byUrl['https://origem.freshservice.com/att/new'].headers.Authorization).toBe('Basic auth-origem');
    expect(byUrl['https://destino.freshservice.com/att/old'].headers.Authorization).toBe('Basic ' + TARGET_AUTH);
    const put = byUrl['https://destino.freshservice.com/api/v2/tickets/1/requested_items/22'];
    expect(put.method).toBe('PUT');
    expect(put.headers.Authorization).toBe('Basic ' + TARGET_AUTH);
    expect(put.body.toString().match(/name="custom_fields\[documents\]\[\]"/g)).toHaveLength(2);
  });

  test('não envia credencial para anexo hospedado em outro ambiente', async function() {
    mockApi({
      1: { type: 'Incident', description: 'x', attachments: [
        { name: 'a.png', attachment_url: 'https://destino.freshservice.com/att/1' }] },
      2: { type: 'Incident', description: '', attachments: [] }
    });
    await run('Tickets_description', { target_domain: 'destino', target_api_key: TARGET_KEY },
      { target_domain: 'origem', target_basic_auth: 'auth-origem' });
    expect(fetch.mock.calls[0][1].headers.Authorization).toBeUndefined();
  });

  test('payload com null ou vazio usa os iparams', async function() {
    for (const extra of [{ target_domain: null, target_api_key: null }, { target_domain: '', target_api_key: '  ' }, {}]) {
      vi.clearAllMocks();
      mockApi({
        1: { type: 'Incident', description: '<p>Original</p>', attachments: [] },
        2: { type: 'Incident', description: '', attachments: [] }
      });
      const result = await run('Tickets_description', extra);
      expect(result).toEqual({ success: true });
      for (const call of $request.invokeTemplate.mock.calls) {
        expect(call[1].context).toMatchObject({ domain: 'example', auth: 'auth' });
      }
      expect(callsOf('updateDescriptionText')).toHaveLength(1);
    }
  });

  test('target_domain e target_api_key são independentes', async function() {
    const tickets = {
      1: { type: 'Incident', description: '<p>Original</p>', attachments: [] },
      2: { type: 'Incident', description: '', attachments: [] }
    };
    mockApi(tickets);
    await run('Tickets_description', { target_domain: 'destino' });
    expect(callsOf('getTicket')[1][1].context).toEqual({ id: '2', domain: 'destino', auth: 'auth' });
    vi.clearAllMocks();
    mockApi(tickets);
    await run('Tickets_description', { target_api_key: TARGET_KEY });
    expect(callsOf('getTicket')[1][1].context).toEqual({ id: '2', domain: 'example', auth: TARGET_AUTH });
  });

  test('credencial do payload não aparece no erro retornado nem no log', async function() {
    const error = vi.spyOn(console, 'error').mockImplementation(function() {});
    $request.invokeTemplate.mockRejectedValueOnce({ status: 500,
      response: 'falha com ' + TARGET_KEY + ' e Basic ' + TARGET_AUTH });
    const result = await run('Tickets_notes', { target_domain: 'destino', target_api_key: TARGET_KEY });
    expect(result.success).toBe(false);
    const output = JSON.stringify(result) + JSON.stringify(error.mock.calls);
    expect(output).not.toContain(TARGET_KEY);
    expect(output).not.toContain(TARGET_AUTH);
    expect(result.error.message).toContain('***');
    error.mockRestore();
  });
});

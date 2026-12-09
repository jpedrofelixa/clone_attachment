const os = require('os');
const vm = require('vm');
const nodeFs = require('fs');

global.renderData = vi.fn();
global.generateTargetUrl = vi.fn().mockResolvedValue('https://example.test/webhook');
global.$files = {
  getSandboxedPath: vi.fn().mockReturnValue(os.tmpdir()),
  upload: vi.fn().mockResolvedValue({ id: 'file-ref' }),
  delete: vi.fn().mockResolvedValue({})
};
global.$request = { invokeTemplate: vi.fn() };
global.fetch = vi.fn();

const context = { exports: {}, require: require, console: console, fetch: global.fetch,
  renderData: global.renderData, generateTargetUrl: global.generateTargetUrl,
  $files: global.$files, $request: global.$request };
vm.runInNewContext(nodeFs.readFileSync('server/server.js', 'utf8'), context);
const server = context.exports;

describe('cópia de anexos', function() {
  test('multipart preserves quoted HTML and newlines', function() {
    const templates = JSON.parse(nodeFs.readFileSync('config/requests.json', 'utf8'));
    const html = '<div class="note">Line 1\nLine 2 \\ end</div>';
    for (const name of ['createNote', 'createReply', 'addTicketAttachment']) {
      const values = { context: { domain: 'example', id: '2', ref: 'file-ref', body: html,
        description: html, private: 'true' }, iparam: { target_basic_auth: 'test' } };
      const rendered = JSON.stringify(templates[name].schema).replace(/<%=([\s\S]+?)%>/g, function(_, expression) {
        return vm.runInNewContext(expression, values);
      });
      const fields = JSON.parse(rendered).formData.fields;
      expect(fields.body || fields.description).toBe(html);
    }
  });

  test('normalizes account URLs and rejects unrelated domains', function() {
    for (const domain of ['example', 'example.freshservice.com', 'https://example.freshservice.com/']) {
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

  test('exige dois tickets distintos', async function() {
    const error = vi.spyOn(console, 'error').mockImplementation(function() {});
    const result = await server.onExternalEventHandler({
      data: { module: 'Tickets_description', source_ticket_id: 10, target_ticket_id: 10 },
      iparams: {}
    });
    expect(result.error.message).toContain('diferentes');
    expect(renderData).not.toHaveBeenCalled();
    expect($request.invokeTemplate).not.toHaveBeenCalled();
    error.mockRestore();
  });

  test('retorna erro estruturado do FDK sem rejeição não tratada', async function() {
    const log = vi.spyOn(console, 'error').mockImplementation(function() {});
    $request.invokeTemplate.mockRejectedValueOnce({ status: 401, response: '{"description":"Authentication failed"}' });
    const result = await server.onExternalEventHandler({
      data: { module: 'Tickets_notes', source_ticket_id: 1, target_ticket_id: 2 },
      iparams: { target_domain: 'example', target_basic_auth: 'auth' }
    });
    expect(result).toEqual({ success: false, error: { status: 401, message: 'HTTP 401: Authentication failed' } });
    expect(renderData).not.toHaveBeenCalled();
    log.mockRestore();
  });

  test('processa mais de um anexo da descrição', async function() {
    const attachment = function(name) {
      return { name: name, attachment_url: 'https://s3.amazonaws.com/test/' + name };
    };
    $request.invokeTemplate.mockImplementation(function(template, options) {
      if (template === 'getTicket') return Promise.resolve({ response: JSON.stringify({ ticket: {
        type: 'Incident', description: '<p>Descrição</p>',
        attachments: options.context.id === '1' ? [attachment('a.png'), attachment('b.png')] : []
      } }) });
      if (template === 'getConversations') return Promise.resolve({ response: JSON.stringify({ conversations: [
        { source: 2, body: '<p>Nota</p>', private: true, attachments: [attachment('c.png'), attachment('d.png')] }
      ] }) });
      return Promise.resolve({ status: 200, response: '{}' });
    });
    await server.onExternalEventHandler({
      data: { module: 'Tickets_description', source_ticket_id: 1, target_ticket_id: 2 },
      iparams: { target_domain: 'example', target_basic_auth: 'auth' }
    });
    const names = $request.invokeTemplate.mock.calls.map(function(call) { return call[0]; });
    expect(names.filter(function(name) { return name === 'addTicketAttachment'; })).toHaveLength(2);
    const updates = $request.invokeTemplate.mock.calls.filter(function(call) { return call[0] === 'addTicketAttachment'; });
    expect(updates[0][1].context.description).toBe('<p>Descrição</p>');
    expect(names.filter(function(name) { return name === 'createNote'; })).toHaveLength(0);
    expect($files.delete).toHaveBeenCalledTimes(2);
  });

  test('pega apenas a primeira nota e todos os anexos dela', async function() {
    const attachment = function(name) {
      return { name: name, attachment_url: 'https://s3.amazonaws.com/test/' + name };
    };
    $request.invokeTemplate.mockImplementation(function(template) {
      if (template === 'getTicket') return Promise.resolve({ response: '{"ticket":{"type":"Incident","attachments":[]}}' });
      if (template === 'getConversations') return Promise.resolve({ response: JSON.stringify({ conversations: [
        { source: 2, body: '<p>Primeira</p>', attachments: [attachment('a.png'), attachment('b.png')] },
        { source: 2, body: '<p>Segunda</p>', attachments: [attachment('c.png')] }
      ] }) });
      return Promise.resolve({ status: 200, response: '{}' });
    });
    await server.onExternalEventHandler({
      data: { module: 'Tickets_notes', source_ticket_id: 1, target_ticket_id: 2 },
      iparams: { target_domain: 'example', target_basic_auth: 'auth' }
    });
    const notes = $request.invokeTemplate.mock.calls.filter(function(call) { return call[0] === 'createNote'; });
    expect(notes).toHaveLength(2);
    expect(notes[0][1].context.body).toBe('<p>Primeira</p>');
  });

  test('copia o conteúdo da descrição sem anexos', async function() {
    $request.invokeTemplate.mockImplementation(function(template) {
      if (template === 'getTicket') return Promise.resolve({ response: '{"ticket":{"type":"Incident","description":"<p>Original</p>","attachments":[]}}' });
      return Promise.resolve({ status: 200, response: '{}' });
    });
    await server.onExternalEventHandler({
      data: { module: 'Tickets_description', source_ticket_id: 1, target_ticket_id: 2 },
      iparams: { target_domain: 'example', target_basic_auth: 'auth' }
    });
    const update = $request.invokeTemplate.mock.calls.find(function(call) { return call[0] === 'updateDescriptionText'; });
    expect(JSON.parse(update[1].body).description).toBe('<p>Original</p>');
  });

  test('copia o conteúdo da primeira nota mesmo sem anexos', async function() {
    $request.invokeTemplate.mockImplementation(function(template) {
      if (template === 'getTicket') return Promise.resolve({ response: '{"ticket":{"type":"Incident","attachments":[]}}' });
      if (template === 'getConversations') return Promise.resolve({ response: '{"conversations":[{"source":2,"private":true,"body":"<p>Primeira</p>","attachments":[]},{"source":2,"body":"<p>Segunda</p>","attachments":[]}]}' });
      return Promise.resolve({ status: 200, response: '{}' });
    });
    await server.onExternalEventHandler({
      data: { module: 'Tickets_notes', source_ticket_id: 1, target_ticket_id: 2 },
      iparams: { target_domain: 'example', target_basic_auth: 'auth' }
    });
    const create = $request.invokeTemplate.mock.calls.find(function(call) { return call[0] === 'createNoteText'; });
    expect(JSON.parse(create[1].body)).toEqual({ body: '<p>Primeira</p>', private: true });
  });

  test('seleciona a primeira resposta, ignorando notas e respostas seguintes', async function() {
    $request.invokeTemplate.mockImplementation(function(template) {
      if (template === 'getTicket') return Promise.resolve({ response: '{"ticket":{"type":"Incident","attachments":[]}}' });
      if (template === 'getConversations') return Promise.resolve({ response: '{"conversations":[{"source":2,"body":"Nota"},{"source":0,"incoming":false,"body":"Resposta 1"},{"source":0,"incoming":false,"body":"Resposta 2"}]}' });
      return Promise.resolve({ status: 200, response: '{}' });
    });
    await server.onExternalEventHandler({
      data: { module: 'Tickets_reply', source_ticket_id: 1, target_ticket_id: 2 },
      iparams: { target_domain: 'example', target_basic_auth: 'auth' }
    });
    const create = $request.invokeTemplate.mock.calls.find(function(call) { return call[0] === 'createReplyText'; });
    expect(JSON.parse(create[1].body).body).toBe('Resposta 1');
  });

  test('envia vários anexos de item requisitado em um único multipart', async function() {
    const attachment = function(name) {
      return { name: name, attachment_url: 'https://s3.amazonaws.com/test/' + name };
    };
    $request.invokeTemplate.mockImplementation(function(template, options) {
      if (template === 'getTicket') return Promise.resolve({ response: JSON.stringify({ ticket: {
        type: 'Service Request', attachments: [], id: Number(options.context.id)
      } }) });
      if (template === 'getRequestedItems') return Promise.resolve({ response: JSON.stringify({ requested_items: [
        { id: Number(options.context.id) === 1 ? 11 : 22, item_id: 7,
          custom_fields: { documents: Number(options.context.id) === 1 ?
            [attachment('one.pdf'), attachment('two.pdf')] : [attachment('old.pdf')] } }
      ] }) });
      if (template === 'getConversations') return Promise.resolve({ response: '{"conversations":[]}' });
      return Promise.resolve({ status: 200, response: '{}' });
    });
    await server.onExternalEventHandler({
      data: { module: 'Tickets_requested_items', source_ticket_id: 1, target_ticket_id: 2 },
      iparams: { target_domain: 'example', target_basic_auth: 'auth' }
    });
    const put = fetch.mock.calls.find(function(call) { return call[1]?.method === 'PUT'; });
    expect(put[1].body.toString().match(/name="custom_fields\[documents\]\[\]"/g)).toHaveLength(3);
    expect(put[0]).toContain('/tickets/2/requested_items/22');
  });
});

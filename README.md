# Cópia de anexos entre tickets Freshservice

App serverless para copiar conteúdo e anexos de um ticket para outro na mesma conta Freshservice. O webhook recebe o módulo e dois IDs; o nome e os bytes de cada arquivo são obtidos do ticket de origem.

## Configuração

Em `fdk run`, abra `/system_settings` e selecione Freshservice. Em `/custom_configs`, informe o subdomínio da conta e Basic Auth em base64 de `CHAVE_API:X`. Os mesmos parâmetros são usados para ler a origem e escrever no destino. A URL do webhook é exclusiva da instalação: mantenha-a privada, pois qualquer pessoa que a possua pode acionar o app.

## Webhook

```json
{
  "module": "Tickets_notes",
  "source_ticket_id": 123,
  "target_ticket_id": 456
}
```

No simulador do FDK, coloque esse objeto dentro de `data` no evento `Common → onExternalEvent`. Para chamada real, use a URL registrada pelo evento `onAppInstall` e envie esse JSON com `Content-Type: application/json`.

`module` é obrigatório e aceita `Tickets_description`, `Tickets_requested_items`, `Tickets_notes` ou `Tickets_reply`. Para notas e respostas, o app filtra as conversas pelo tipo escolhido e copia os anexos da primeira (`[0]`).

## Mapeamento

- Descrição → conteúdo e anexos da descrição do ticket de origem. A descrição do destino é substituída.
- Notas → conteúdo e todos os anexos da primeira nota (`[0]`) no destino, preservando a visibilidade.
- Respostas → conteúdo e todos os anexos da primeira resposta (`[0]`) no destino. **Isso pode enviar email ao solicitante do ticket de destino.**
- Itens requisitados: o app identifica o item correspondente pelo ID do catálogo e envia todos os anexos de cada campo em um único multipart. Os anexos já existentes no campo de destino são incluídos no mesmo pedido para não serem substituídos.

O app não solicita nome de arquivo. Ele usa o nome retornado pela API de origem. Múltiplos anexos de descrição, notas, respostas e itens requisitados são processados. Cada anexo de nota ou resposta gera uma nova conversa no destino; portanto, vários anexos de uma mesma resposta podem gerar várias notificações.

## Limites de validação

A API do Freshservice documenta os endpoints de ticket, conversas e itens requisitados. Leituras de metadados e uploads comuns usam `$request.invokeTemplate`. Downloads binários e a atualização multipart de itens requisitados usam HTTP direto, conforme exceção autorizada pelo usuário. `fdk validate` e os testes com mocks não substituem um teste real. Consulte o log do `fdk run` após a simulação e confirme os anexos no ticket de destino.

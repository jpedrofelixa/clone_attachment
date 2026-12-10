# Cópia de anexos entre tickets Freshservice

App serverless para copiar conteúdo e anexos de um ticket para outro, na mesma conta Freshservice ou entre duas contas `*.freshservice.com`. O webhook recebe o módulo, dois IDs e, opcionalmente, o domínio e a chave de API do ambiente de destino; o nome e os bytes de cada arquivo são obtidos do ticket de origem.

## Configuração

Em `fdk run`, abra `/system_settings` e selecione Freshservice. Em `/custom_configs`, informe o subdomínio da conta e Basic Auth em base64 de `CHAVE_API:X`. Esses parâmetros são sempre usados para ler a origem e também valem para o destino quando o payload não informa outro ambiente. A URL do webhook é exclusiva da instalação: mantenha-a privada, pois qualquer pessoa que a possua pode acionar o app.

## Webhook

```json
{
  "module": "Tickets_notes",
  "source_ticket_id": 123,
  "target_ticket_id": 456,
  "target_domain": "ambiente",
  "target_api_key": "CHAVE_API_DO_DESTINO"
}
```

No simulador do FDK, coloque esse objeto dentro de `data` no evento `Common → onExternalEvent`. Para chamada real, use a URL registrada pelo evento `onAppInstall` e envie esse JSON com `Content-Type: application/json`.

`module` é obrigatório e aceita `Tickets_description`, `Tickets_requested_items`, `Tickets_notes` ou `Tickets_reply`. Para notas e respostas, o app filtra as conversas pelo tipo escolhido e copia os anexos da primeira (`[0]`).

### Opções de `module`

| `module` | O que copia da origem | Como entra no destino |
|---|---|---|
| `Tickets_description` | Descrição e anexos da descrição | Se o destino já tem descrição, só os anexos são adicionados. Se não tem, recebe descrição e anexos. |
| `Tickets_requested_items` | Anexos dos itens requisitados | Só os anexos, no item requisitado do destino, qualquer que seja o item de catálogo. A origem precisa ser solicitação de serviço e o destino precisa ter ao menos um item. |
| `Tickets_notes` | Texto e anexos da primeira nota | Cria uma única nota nova com o texto e todos os anexos, mantendo a visibilidade (pública ou privada). |
| `Tickets_reply` | Texto e anexos da primeira resposta | Cria uma única resposta nova com o texto e todos os anexos. Isso pode enviar email ao solicitante. |

### Origem x destino

| Campo | O que enviar | Se vier `null`, vazio ou ausente |
|---|---|---|
| `target_domain` | Ambiente de destino: `ambiente`, `ambiente.freshservice.com` ou a URL completa | É considerado o ambiente padrão, ou seja, o domínio configurado na instalação do app. Origem e destino ficam no mesmo ambiente. |
| `target_api_key` | Chave de API crua do destino (o app converte para Basic Auth) | Usa a credencial padrão, configurada na instalação do app |

- `target_domain`: subdomínio ou URL do ambiente de destino (`ambiente`, `ambiente.freshservice.com` ou `https://ambiente.freshservice.com/`). Somente domínios `*.freshservice.com` são aceitos.
- `target_api_key`: chave de API do destino, sem codificação. O app a converte para Basic (`base64(chave + ':X')`).
- Os dois campos são opcionais e independentes. Quando ausentes, `null` ou vazios, o app usa o domínio e a credencial configurados na instalação (caso de mesmo ambiente).
- A origem é sempre lida com o domínio e a credencial da instalação. Todas as leituras e escritas do destino, inclusive o download dos anexos já existentes no item de destino, usam o domínio e a credencial resolvidos do payload.
- IDs iguais de origem e destino só são recusados quando o domínio de destino é o mesmo da origem.
- A chave enviada no payload não é registrada em log nem devolvida em mensagens de erro. Como ela trafega no corpo da chamada, use o webhook somente por HTTPS e a partir de um sistema confiável.

## Mapeamento

- Descrição → se o ticket de destino ainda não tem descrição, o app copia o conteúdo e os anexos da descrição da origem. Se o destino já tem descrição (texto não vazio), ela é preservada: o app adiciona os anexos da descrição da origem reenviando, no mesmo envio, a própria descrição do destino no campo `description` (a da origem não é usada); se a origem não tiver anexos, nada é escrito. Em ambos os casos, todos os anexos seguem em um único PUT.
- Notas → uma única nota no destino com o conteúdo e todos os anexos da primeira nota (`[0]`), preservando a visibilidade.
- Respostas → uma única resposta no destino com o conteúdo e todos os anexos da primeira resposta (`[0]`). **Isso pode enviar email ao solicitante do ticket de destino.**
- Itens requisitados → o app apenas adiciona os anexos dos itens da origem a um item requisitado do destino, qualquer que seja o item de catálogo. Para cada item da origem com anexos, a preferência é o item de destino com o mesmo ID de catálogo ainda não usado; depois, o primeiro item de destino ainda não usado; por fim, o primeiro item do destino. Só há erro se o destino não tiver nenhum item requisitado. Se o item de destino tiver o mesmo campo personalizado, os anexos vão para esse campo (`custom_fields[campo][]`); caso contrário, vão para os anexos do próprio item (`attachments[]`). Tudo o que cai no mesmo item e campo segue em um único multipart, junto com os anexos já existentes ali, para nada ser substituído. Nenhum outro campo é enviado. A origem precisa ser uma solicitação de serviço e cada envio é limitado a 40 MB.

O app não solicita nome de arquivo. Ele usa o nome retornado pela API de origem. Múltiplos anexos de descrição, notas, respostas e itens requisitados são processados. Todos os anexos de uma descrição, nota ou resposta seguem em um único envio multipart, de modo que cada execução cria no máximo uma nota ou uma resposta no destino. A soma dos anexos de um mesmo envio é limitada a 40 MB; acima disso o app devolve erro e não envia nada.

## Limites de validação

A API do Freshservice documenta os endpoints de ticket, conversas e itens requisitados. Leituras de metadados e escritas só de texto (corpo JSON) usam `$request.invokeTemplate`. Os request templates do app usam apenas substituição simples `<%= context.campo %>`: em teste real, a plataforma instalada gravou no destino o texto literal de uma expressão JavaScript (`<%= JSON.stringify(...) %>`) em vez de avaliá-la, embora `fdk validate` e os testes locais a aceitassem. Por isso, downloads binários e todo envio multipart (descrição com anexos, nota, resposta e itens requisitados) usam HTTP direto (`fetch` + `form-data`) com a credencial do ambiente de destino, conforme exceção autorizada pelo usuário; o app não usa mais `$files`. Até a data desta versão, só o download e a criação de nota em outra conta tinham sido observados em execução real, ainda no envio por template; os envios diretos de nota, resposta, descrição e itens requisitados foram verificados apenas com mocks. `fdk validate` e os testes com mocks não substituem um teste real. Consulte o log do `fdk run` após a simulação e confirme os anexos no ticket de destino.

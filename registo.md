# Registo do Reporta

## Diagnóstico inicial

**(a)** Se os dois pontos estiverem até 15 m um do outro e o buraco ainda estiver por resolver, a comunicação da Ana cria a ocorrência e a do Bruno reforça-a. Fica uma ocorrência com duas comunicações. Se for a Ana a voltar a comunicá-la com o mesmo identificador, o servidor devolve `ja-comunicada` e o contador mantém-se.

**(b)** Com uma precisão de 60 m, duas medições do mesmo buraco podem cair a mais de 15 m uma da outra e originar duas ocorrências. Também pode acontecer o inverso: dois buracos diferentes podem aparecer no GPS perto o suficiente para serem tratados como o mesmo. A interface deve mostrar os 60 m e avisar que a precisão é pior do que o raio de 15 m. Com ligação, deve pedir ao cidadão que ajuste o ponto no mapa. Sem ligação, a comunicação segue para a fila local com a precisão medida.

**(c)** Quando receber a confirmação de que a comunicação foi juntada à ocorrência 87, o dispositivo guarda em `minhas` a associação do `idLocal` ao `ocorrenciaId: 87`, atualiza a ocorrência 87 com os dados devolvidos e retira o registo de `pendentes`. Estas três alterações ficam na mesma transação. A interface passa a mostrar «Juntada à n.º 87».

**(d)** Sem rede, a página nem chega a consultar as semelhantes. Com rede, duas pessoas podem consultar quase ao mesmo tempo, antes de qualquer uma enviar a comunicação, e ambas obter uma lista vazia. Quando cada pedido chega, o servidor volta a procurar entre as ocorrências que existem nesse momento.

## 4.1 · Pedidos e estratégia

| Pedido | `Cache-Control` | Quem o faz | Funciona sem rede? | Pode ser repetido sem efeitos adicionais? |
| --- | --- | --- | --- | --- |
| `GET /v1/categorias` | `public, max-age=86400` | Service worker, para atualizar `meta` | A página usa as categorias já guardadas em `meta`. A atualização pede ligação. | Sim |
| `GET /v1/ocorrencias/semelhantes` | `no-store` | Página, antes de guardar a comunicação | Exige ligação. Sem rede, a comunicação fica pendente. | Sim |
| `GET /v1/ocorrencias?bbox=` | `no-store` | Página, ao consultar o mapa | Exige ligação para consultar a área. | Sim |
| `POST /v1/ocorrencias` sem `Idempotency-Key` | `no-store` | Service worker, ao enviar a fila | O envio aguarda ligação. | Sem garantia. Cada tentativa é tratada como um novo pedido. |
| `POST /v1/ocorrencias` com `Idempotency-Key` | `no-store` | Service worker, ao enviar a fila | O envio aguarda ligação. | Sim, com o mesmo cidadão, chave e corpo durante 24 h. |
| `POST /v1/ocorrencias/{id}/reforcos` com `Idempotency-Key` | `no-store` | Service worker, ao enviar a fila | O envio aguarda ligação. | Sim, com o mesmo cidadão, chave e corpo durante 24 h. |
| `GET /v1/ocorrencias/alteracoes` | `no-store` | Service worker, depois de enviar a fila | Exige ligação para receber alterações novas. | Sim, incluindo com o mesmo cursor. |
| `GET /v1/ocorrencias/{id}/fotografia` | `no-store` | Página, ao abrir uma ocorrência com fotografia | Exige ligação. | Sim |
| `PATCH /v1/admin/ocorrencias/{id}` | `no-store` | Administrador | Exige ligação. | Sim. Repetir o mesmo estado não volta a alterar a ocorrência. |


### Antes de avançar

**Identidade.** Sem OAuth, os dois `POST` e o pedido de alterações levam `X-Cidadao`, com o UUID que o dispositivo guarda em `meta`. Com OAuth, o browser envia o cookie de sessão `HttpOnly` e o servidor associa a sessão à conta do cidadão. O `PATCH` de administração usa `X-Admin-Token`.

**Candidatas.** A consulta de semelhantes vai sempre à rede. Uma resposta antiga pode omitir uma ocorrência entretanto criada ou mostrar uma ocorrência já resolvida. Guardamos na Cache API os ficheiros da interface, ficando as respostas de `/v1/` fora dessa cache.

## 4.2 · Servidor

### Antes de avançar

**Corridas.** O Node executa o JavaScript numa só thread. Enquanto um handler corre sem `await`, nenhum outro pedido é tratado. A procura da semelhante e a gravação da ocorrência ficam no mesmo bloco síncrono. Assim, quando dois cidadãos comunicam o mesmo buraco ao mesmo tempo, o segundo pedido já encontra a ocorrência criada pelo primeiro e reforça-a. Com um `await` entre a procura e a escrita, os dois pedidos podiam procurar antes de qualquer um gravar e criar duas ocorrências. Pela mesma razão, o ficheiro JSON é escrito com `writeFileSync`.

**Idempotência.** A `Idempotency-Key` identifica a intenção do cidadão, não cada envio. O dispositivo gera-a quando a comunicação entra na fila e reutiliza-a em todas as tentativas. Quando a resposta se perde, a repetição com a mesma chave e o mesmo corpo recebe a resposta guardada, com `Idempotent-Replayed: true`, sem criar outra ocorrência nem somar outra comunicação. A resposta só fica guardada depois de o pedido ter sucesso. Um `400` ou um `503` não ficam presos à chave, e a repetição seguinte é tratada como um pedido normal. A mesma chave com outro corpo indica um erro do cliente, por isso o servidor responde `409` em vez de escolher um dos corpos. As chaves são guardadas por cidadão, para que chaves iguais em dispositivos diferentes não colidam.

**`ja-comunicada` e idempotência.** As duas proteções são diferentes. A idempotência trata a repetição do mesmo envio. `ja-comunicada` trata o mesmo cidadão a comunicar outra vez o mesmo problema, já com uma chave nova: o servidor encontra a ocorrência, vê que o cidadão já a comunicou e não sobe o contador.

**Cursor.** O cursor devolvido é o valor atual do contador `versao` do servidor. Cada criação, reforço ou mudança de estado recebe um número maior do que todos os anteriores. Assim, `alteracoes?desde=<cursor>` devolve só o que mudou depois, e repetir com o mesmo cursor devolve as mesmas alterações, sem perder nenhuma. Usar `atualizadaEm` falharia com duas alterações no mesmo milissegundo ou com relógios diferentes.

**Falhas simuladas.** O `503` é devolvido antes de qualquer processamento e não altera dados, por isso o cliente pode repetir o pedido depois dos 2 segundos indicados em `Retry-After`. A perda de resposta acontece depois de o pedido ser executado e guardado, que é o caso em que só a `Idempotency-Key` evita o duplicado.

### Categorias e raios

| Código | Descrição | Raio (m) | Justificação |
| --- | --- | --- | --- |
| `buraco` | Buraco na via | 15 | Valor do enunciado. |
| `semaforo` | Semáforo avariado | 30 | Num cruzamento, cidadãos em esquinas diferentes comunicam o mesmo conjunto de semáforos. |
| `iluminacao` | Iluminação pública | 20 | Fica abaixo da distância habitual entre candeeiros, para não juntar dois candeeiros vizinhos. |
| `sinalizacao` | Sinalização danificada | 20 | Um sinal é visto e fotografado de vários pontos da via. |
| `outro` | Outro problema | 15 | O mesmo raio do `buraco`, por ser uma categoria genérica. |

**Identificadores.** O contrato define `Ocorrencia.id` como inteiro (`/v1/ocorrencias/87`), por isso as ocorrências recebem um número sequencial. `crypto.randomUUID()` gera o identificador de cada comunicação (criação ou reforço), que regista o cidadão e a ocorrência.

## Evidência dos critérios de aceitação

Comandos executados no Git Bash, na pasta `servidor`. O servidor foi arrancado com `PORT=3100 ADMIN_TOKEN=segredo node servidor.js` e sem `dados.json`. As respostas JSON longas aparecem resumidas com `…`. Os cabeçalhos `Date`, `ETag`, `Content-Length` e `Connection` foram omitidos. Os ids das ocorrências seguem a ordem real de execução, que não é a ordem dos critérios.

```bash
U=http://localhost:3100
A=11111111-1111-4111-8111-111111111111
B=22222222-2222-4222-8222-222222222222
C=33333333-3333-4333-8333-333333333333
J='Content-Type: application/json'
```

### Critério 1 · Nenhuma rota responde `501` e as respostas seguem o contrato

`servidor.js` deixou de ter `responderNaoImplementado`. As 8 rotas responderam assim no ensaio:

| Rota | Respostas obtidas | Onde |
| --- | --- | --- |
| `GET /v1/categorias` | `200` | Critério 2 |
| `POST /v1/ocorrencias` | `201`, `200`, `400`, `401`, `409`, `503` | Critérios 3 a 9 e abaixo |
| `POST /v1/ocorrencias/{id}/reforcos` | `201`, `404`, `409`, `410` | Critérios 7 e 10 e abaixo |
| `GET /v1/ocorrencias/semelhantes` | `200` | Abaixo |
| `GET /v1/ocorrencias?bbox=` | `200`, `400` | Abaixo e critérios 8 e 11 |
| `GET /v1/ocorrencias/{id}/fotografia` | `200`, `404` | Abaixo |
| `GET /v1/ocorrencias/alteracoes` | `200` | Critério 10 |
| `PATCH /v1/admin/ocorrencias/{id}` | `200`, `403` | Critério 10 |

Leituras:

```
$ curl -si "$U/v1/ocorrencias/semelhantes?categoria=buraco&lat=40.6566&lng=-7.9125"
HTTP/1.1 200 OK
Cache-Control: no-store

{"candidatas":[{"ocorrencia":{"id":1,…},"distancia":0},{"ocorrencia":{"id":4,…},"distancia":0}]}

$ curl -si "$U/v1/ocorrencias?bbox=-7.93,40.65,-7.9,40.68"
HTTP/1.1 200 OK
Cache-Control: no-store

[{"id":1,…},{"id":2,…},{"id":3,…},{"id":4,…},{"id":5,…}]

# ocorrência 6, criada com fotografia
$ curl -s $U/v1/ocorrencias/6/fotografia -o foto.jpg -w '%{http_code} %{content_type}\n'
200 image/jpeg
```

Erros, todos com `Cache-Control: no-store` e o esquema `Erro`:

```
# sem X-Cidadao
$ curl -si -X POST $U/v1/ocorrencias -H "$J" -d '{"categoria":"buraco","descricao":"Sem cabecalho de cidadao","localizacao":{"lat":40.6566,"lng":-7.9125,"precisao":8}}'
HTTP/1.1 401 Unauthorized
Cache-Control: no-store

{"codigo":"CIDADAO_EM_FALTA","mensagem":"O cabeçalho X-Cidadao está ausente ou não é um UUID válido."}

# Idempotency-Key que não é UUID
$ curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $A" -H "Idempotency-Key: nao-e-uuid" -d '{"categoria":"buraco","descricao":"Chave invalida no pedido","localizacao":{"lat":40.6566,"lng":-7.9125,"precisao":8}}'
HTTP/1.1 400 Bad Request
Cache-Control: no-store

{"codigo":"CHAVE_IDEMPOTENCIA_INVALIDA","mensagem":"O cabeçalho Idempotency-Key tem de ser um UUID."}

$ curl -si "$U/v1/ocorrencias?bbox=abc"
HTTP/1.1 400 Bad Request
Cache-Control: no-store

{"codigo":"PEDIDO_INVALIDO","mensagem":"O parâmetro bbox tem de ser oeste,sul,este,norte em graus."}

$ curl -si $U/v1/ocorrencias/1/fotografia
HTTP/1.1 404 Not Found
Cache-Control: no-store

{"codigo":"FOTOGRAFIA_INEXISTENTE","mensagem":"A ocorrência ou a respetiva fotografia não existe."}

$ curl -si -X POST $U/v1/ocorrencias/999/reforcos -H "X-Cidadao: $C"
HTTP/1.1 404 Not Found
Cache-Control: no-store

{"codigo":"OCORRENCIA_INEXISTENTE","mensagem":"A ocorrência indicada não existe."}

$ curl -si -X PATCH $U/v1/admin/ocorrencias/2 -H "$J" -H "X-Admin-Token: errado" -d '{"estado":"resolvida"}'
HTTP/1.1 403 Forbidden
Cache-Control: no-store

{"codigo":"TOKEN_ADMIN_INVALIDO","mensagem":"O token de administração está ausente ou é inválido."}
```

### Critério 2 · `GET /v1/categorias` devolve as cinco categorias com os raios

Os raios estão justificados em «Categorias e raios».

```
$ curl -si $U/v1/categorias
HTTP/1.1 200 OK
Cache-Control: public, max-age=86400
Content-Type: application/json; charset=utf-8

[{"codigo":"buraco","descricao":"Buraco na via","raio":15},{"codigo":"semaforo","descricao":"Semáforo avariado","raio":30},{"codigo":"iluminacao","descricao":"Iluminação pública","raio":20},{"codigo":"sinalizacao","descricao":"Sinalização danificada","raio":20},{"codigo":"outro","descricao":"Outro problema","raio":15}]
```

### Critério 3 · Dois cidadãos e um `buraco` a menos de 15 m

```
$ curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $A" -d '{"categoria":"buraco","descricao":"Buraco fundo junto a passadeira","localizacao":{"lat":40.6566,"lng":-7.9125,"precisao":8}}'
HTTP/1.1 201 Created
Location: /v1/ocorrencias/1
Cache-Control: no-store

{"resultado":"criada","ocorrencia":{"id":1,"categoria":"buraco",…,"estado":"aberta","comunicacoes":1,…,"versao":1}}

# B a 9 m
$ curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $B" -d '{"categoria":"buraco","descricao":"Buraco grande na estrada","localizacao":{"lat":40.656681,"lng":-7.9125,"precisao":6}}'
HTTP/1.1 200 OK
Location: /v1/ocorrencias/1
Cache-Control: no-store

{"resultado":"reforcada","ocorrencia":{"id":1,…,"comunicacoes":2,…,"versao":2}}
```

### Critério 4 · O mesmo cidadão repete a comunicação

```
$ curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $A" -d '{"categoria":"buraco","descricao":"Buraco fundo junto a passadeira","localizacao":{"lat":40.6566,"lng":-7.9125,"precisao":8}}'
HTTP/1.1 200 OK
Location: /v1/ocorrencias/1
Cache-Control: no-store

{"resultado":"ja-comunicada","ocorrencia":{"id":1,…,"comunicacoes":2,…,"versao":2}}
```

### Critério 5 · Categoria diferente, distância acima do raio ou ocorrência resolvida criam uma nova

```
# distância acima do raio: 22 m da ocorrência 1
$ curl -s -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $B" -d '{"categoria":"buraco","descricao":"Outro buraco mais acima","localizacao":{"lat":40.656798,"lng":-7.9125,"precisao":5}}'
{"resultado":"criada","ocorrencia":{"id":2,"categoria":"buraco",…,"comunicacoes":1,…,"versao":3}}

# categoria diferente: iluminacao no mesmo ponto da ocorrência 1
$ curl -s -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $A" -d '{"categoria":"iluminacao","descricao":"Candeeiro apagado no passeio","localizacao":{"lat":40.6566,"lng":-7.9125,"precisao":8}}'
{"resultado":"criada","ocorrencia":{"id":3,"categoria":"iluminacao",…,"comunicacoes":1,…,"versao":4}}

# ocorrência resolvida: no ponto da ocorrência 2, depois do PATCH do critério 10
$ curl -s -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $B" -d '{"categoria":"buraco","descricao":"Buraco grande na estrada","localizacao":{"lat":40.656798,"lng":-7.9125,"precisao":6}}'
{"resultado":"criada","ocorrencia":{"id":7,"categoria":"buraco",…,"comunicacoes":1,…,"versao":10}}

# recusadas: o cidadão recusou as candidatas 1 e 3
$ curl -s -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $C" -d '{"categoria":"buraco","descricao":"Buraco que nao e nenhum dos outros","localizacao":{"lat":40.6566,"lng":-7.9125,"precisao":8},"recusadas":[1,3]}'
{"resultado":"criada","ocorrencia":{"id":4,"categoria":"buraco",…,"comunicacoes":1,…,"versao":5}}
```

### Critério 6 · Descrição curta ou fotografia acima de 300 KB dão `400`

```
$ curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $A" -d '{"categoria":"buraco","descricao":"Curta","localizacao":{"lat":40.6566,"lng":-7.9125,"precisao":8}}'
HTTP/1.1 400 Bad Request
Cache-Control: no-store

{"codigo":"PEDIDO_INVALIDO","mensagem":"A descrição tem de ter entre 10 e 500 caracteres."}

# foto-grande.json: fotografia com 301 KB depois de descodificada
$ curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $A" --data-binary @foto-grande.json
HTTP/1.1 400 Bad Request
Cache-Control: no-store

{"codigo":"PEDIDO_INVALIDO","mensagem":"A fotografia não pode ter mais de 300 KB."}
```

### Critério 7 · Repetição com a mesma `Idempotency-Key`

```
$ curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $C" -H "Idempotency-Key: aaaaaaaa-0000-4000-8000-000000000001" -d '{"categoria":"semaforo","descricao":"Semaforo sempre vermelho","localizacao":{"lat":40.66,"lng":-7.91,"precisao":4}}'
HTTP/1.1 201 Created
Location: /v1/ocorrencias/5
Cache-Control: no-store

{"resultado":"criada","ocorrencia":{"id":5,…,"comunicacoes":1,…,"versao":6}}

# o mesmo comando, repetido
HTTP/1.1 201 Created
Location: /v1/ocorrencias/5
Cache-Control: no-store
Idempotent-Replayed: true

{"resultado":"criada","ocorrencia":{"id":5,…,"comunicacoes":1,…,"versao":6}}

$ curl -si -X POST $U/v1/ocorrencias/1/reforcos -H "$J" -H "X-Cidadao: $C" -H "Idempotency-Key: aaaaaaaa-0000-4000-8000-000000000002" -d '{"comentario":"Continua la"}'
HTTP/1.1 201 Created
Cache-Control: no-store

{"resultado":"reforcada","ocorrencia":{"id":1,…,"comunicacoes":3,…,"versao":7}}

# o mesmo comando, repetido: o contador continua em 3
HTTP/1.1 201 Created
Cache-Control: no-store
Idempotent-Replayed: true

{"resultado":"reforcada","ocorrencia":{"id":1,…,"comunicacoes":3,…,"versao":7}}

# mesma chave, corpo diferente
$ curl -si -X POST $U/v1/ocorrencias/1/reforcos -H "$J" -H "X-Cidadao: $C" -H "Idempotency-Key: aaaaaaaa-0000-4000-8000-000000000002" -d '{"comentario":"Outro texto"}'
HTTP/1.1 409 Conflict
Cache-Control: no-store

{"codigo":"CONFLITO_IDEMPOTENCIA","mensagem":"Esta Idempotency-Key já foi usada com um corpo diferente."}
```

### Critério 8 · `SIMULAR_PERDA_RESPOSTA=1`

Servidor arrancado com `SIMULAR_PERDA_RESPOSTA=1 PORT=3100 ADMIN_TOKEN=segredo node servidor.js`.

```
$ curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $A" -H "Idempotency-Key: aaaaaaaa-0000-4000-8000-000000000003" -d '{"categoria":"outro","descricao":"Banco de jardim partido","localizacao":{"lat":40.64,"lng":-7.93,"precisao":5}}'
curl: (52) Empty reply from server

# o mesmo comando, repetido
HTTP/1.1 201 Created
Location: /v1/ocorrencias/8
Cache-Control: no-store
Idempotent-Replayed: true

{"resultado":"criada","ocorrencia":{"id":8,…,"comunicacoes":1,…,"versao":11}}

# só existe uma ocorrência nesse ponto
$ curl -s "$U/v1/ocorrencias?bbox=-7.931,40.639,-7.929,40.641"
[{"id":8,"categoria":"outro","descricao":"Banco de jardim partido",…}]
```

### Critério 9 · `SIMULAR_503`

Servidor arrancado com `SIMULAR_503=1 PORT=3100 ADMIN_TOKEN=segredo node servidor.js`.

```
$ curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $A" -d '{"categoria":"outro","descricao":"Papeleira arrancada","localizacao":{"lat":40.63,"lng":-7.94,"precisao":5}}'
HTTP/1.1 503 Service Unavailable
Retry-After: 2
Cache-Control: no-store

{"codigo":"INDISPONIVEL","mensagem":"O serviço está temporariamente indisponível. Tente de novo."}

# o mesmo comando, repetido: já é tratado normalmente
HTTP/1.1 201 Created
Location: /v1/ocorrencias/9
Cache-Control: no-store

{"resultado":"criada","ocorrencia":{"id":9,…,"comunicacoes":1,…,"versao":12}}
```

### Critério 10 · `PATCH` para `resolvida`, alterações e `410`

```
# cursor antes do PATCH
$ curl -s "$U/v1/ocorrencias/alteracoes?desde=0" -H "X-Cidadao: $A"
{"alteracoes":[{"id":3,…,"versao":4},{"id":1,…,"versao":7},{"id":6,…,"versao":8}],"cursor":8}

$ curl -si -X PATCH $U/v1/admin/ocorrencias/2 -H "$J" -H "X-Admin-Token: segredo" -d '{"estado":"resolvida"}'
HTTP/1.1 200 OK
Cache-Control: no-store

{"id":2,…,"estado":"resolvida","comunicacoes":1,…,"versao":9}

# (o servidor foi reiniciado aqui: ver critério 11)

# B comunicou a ocorrência 2: aparece com o cursor anterior
$ curl -s "$U/v1/ocorrencias/alteracoes?desde=8" -H "X-Cidadao: $B"
{"alteracoes":[{"id":2,…,"estado":"resolvida",…,"versao":9}],"cursor":9}

# A não comunicou a ocorrência 2: não aparece
$ curl -s "$U/v1/ocorrencias/alteracoes?desde=8" -H "X-Cidadao: $A"
{"alteracoes":[],"cursor":9}

$ curl -si -X POST $U/v1/ocorrencias/2/reforcos -H "X-Cidadao: $C"
HTTP/1.1 410 Gone
Cache-Control: no-store

{"codigo":"OCORRENCIA_RESOLVIDA","mensagem":"A ocorrência foi resolvida e já não aceita reforços."}
```

### Critério 11 · Os dados sobrevivem a um reinício e `express` é a única dependência

Depois do `PATCH` do critério 10, o servidor foi parado e arrancado de novo, sem apagar `dados.json`:

```
$ PORT=3100 ADMIN_TOKEN=segredo node servidor.js
Reporta disponível em http://localhost:3100/

# as ocorrências continuam lá (a 2 já não aparece por estar resolvida)
$ curl -s "$U/v1/ocorrencias?bbox=-7.93,40.64,-7.9,40.68"
[{"id":1,…,"comunicacoes":3,…},{"id":3,…},{"id":4,…},{"id":5,…},{"id":6,…,"temFotografia":true,…}]
```

O contador `versao` também foi recuperado: o `PATCH` deu a `versao` 9 antes do reinício e a ocorrência seguinte recebeu a 10 (critério 5).

```
$ git check-ignore -v servidor/dados.json
.gitignore:3:servidor/dados.json	servidor/dados.json

$ node -e "console.log(Object.keys(require('./package.json').dependencies))"
[ 'express' ]
```

## Arranque local

No PowerShell, a partir da raiz do repositório:

```powershell
cd servidor
if (-not (Test-Path .env)) { Copy-Item .env.exemplo .env }
npm.cmd install
node --env-file=.env servidor.js
```

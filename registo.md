# Registo do Reporta

## Diagnóstico inicial

**(a)** Se os dois pontos estiverem até 15 m um do outro e o buraco ainda estiver por resolver, a comunicação da Ana cria a ocorrência e a do Bruno reforça-a. Fica uma ocorrência com duas comunicações. Se for a Ana a voltar a comunicá-la com o mesmo identificador, o servidor devolve `ja-comunicada` e o contador mantém-se.

**(b)** Com uma precisão de 60 m, duas medições do mesmo buraco podem cair a mais de 15 m uma da outra e originar duas ocorrências. Também pode acontecer o inverso: dois buracos diferentes podem aparecer no GPS perto o suficiente para serem tratados como o mesmo. A interface deve mostrar os 60 m e avisar que a precisão é pior do que o raio de 15 m. Com ligação, deve pedir ao cidadão que ajuste o ponto no mapa. Sem ligação, a comunicação segue para a fila local com a precisão medida.

**(c)** Quando receber a confirmação de que a comunicação foi juntada à ocorrência 87, o dispositivo guarda em `minhas` a associação do `idLocal` ao `ocorrenciaId: 87`, atualiza a ocorrência 87 com os dados devolvidos e retira o registo de `pendentes`. Estas três alterações ficam na mesma transação. A interface passa a mostrar «Juntada à n.º 87».

**(d)** Sem rede, a página nem chega a consultar as semelhantes. Com rede, duas pessoas podem consultar quase ao mesmo tempo, antes de qualquer uma enviar a comunicação, e ambas obter uma lista vazia. Quando cada pedido chega, o servidor volta a procurar entre as ocorrências que existem nesse momento.

## 4.1 · Pedidos e estratégia

| Pedido                                                     | `Cache-Control`         | Quem o faz                                     | Funciona sem rede?                                                             | Pode ser repetido sem efeitos adicionais?                     |
| ---------------------------------------------------------- | ----------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| `GET /v1/categorias`                                       | `public, max-age=86400` | Página, ao arrancar, e guarda-as em `meta`     | A página usa as categorias já guardadas em `meta`. A atualização pede ligação. | Sim                                                           |
| `GET /v1/ocorrencias/semelhantes`                          | `no-store`              | Página, antes de guardar a comunicação         | Exige ligação. Sem rede, a comunicação fica pendente.                          | Sim                                                           |
| `GET /v1/ocorrencias?bbox=`                                | `no-store`              | Página, ao consultar o mapa                    | Exige ligação para consultar a área.                                           | Sim                                                           |
| `POST /v1/ocorrencias` sem `Idempotency-Key`               | `no-store`              | Service worker, ao enviar a fila               | O envio aguarda ligação.                                                       | Sem garantia. Cada tentativa é tratada como um novo pedido.   |
| `POST /v1/ocorrencias` com `Idempotency-Key`               | `no-store`              | Service worker, ao enviar a fila               | O envio aguarda ligação.                                                       | Sim, com o mesmo cidadão, chave e corpo durante 24 h.         |
| `POST /v1/ocorrencias/{id}/reforcos` com `Idempotency-Key` | `no-store`              | Service worker, ao enviar a fila               | O envio aguarda ligação.                                                       | Sim, com o mesmo cidadão, chave e corpo durante 24 h.         |
| `GET /v1/ocorrencias/alteracoes`                           | `no-store`              | Service worker, depois de enviar a fila        | Exige ligação para receber alterações novas.                                   | Sim, incluindo com o mesmo cursor.                            |
| `GET /v1/ocorrencias/{id}/fotografia`                      | `no-store`              | Página, ao abrir uma ocorrência com fotografia | Exige ligação.                                                                 | Sim                                                           |
| `PATCH /v1/admin/ocorrencias/{id}`                         | `no-store`              | Administrador                                  | Exige ligação.                                                                 | Sim. Repetir o mesmo estado não volta a alterar a ocorrência. |
| `GET /v1/auth/github/inicio` e `/retorno`                  | `no-store`              | Browser, ao navegar em «Entrar com GitHub»     | Exige ligação. Sem rede, a página avisa e não navega.                          | Não. Cada entrada tem `state` e `code_verifier` novos.        |
| `GET /v1/sessao`                                           | `no-store`              | Página, ao arrancar e quando a rede volta      | A página usa a última sessão guardada em `meta`.                               | Sim                                                           |
| `DELETE /v1/sessao`                                        | `no-store`              | Página, em «Sair»                              | Exige ligação. Sem rede, a página avisa e a sessão continua.                   | Sim                                                           |

### Antes de avançar

**Identidade.** Sem OAuth, os dois `POST` e o pedido de alterações levam `X-Cidadao`, com o UUID que o dispositivo guarda em `meta`. Com OAuth, o browser envia o cookie de sessão `HttpOnly` e o servidor associa a sessão à conta do cidadão. O `PATCH` de administração usa `X-Admin-Token`.

**Candidatas.** A consulta de semelhantes vai sempre à rede. Uma resposta antiga pode omitir uma ocorrência entretanto criada ou mostrar uma ocorrência já resolvida. Guardamos na Cache API os ficheiros da interface, ficando as respostas de `/v1/` fora dessa cache.

## 4.2 · Servidor

### Antes de avançar

**Corridas.** No sprint anterior a procura e a gravação estavam no mesmo bloco, sem `await`. Como o Node só executa um pedido de cada vez, o segundo pedido já encontrava a ocorrência criada pelo primeiro.

Com MongoDB isto deixou de ser verdade. Entre o `find` e o `create` há `await`, e nesse intervalo o Node pode tratar outro pedido. A Ana e o Bruno podiam os dois não encontrar nada e criar duas ocorrências.

Para resolver, usámos uma fila de promessas por categoria (`serializarPorCategoria` no `servidor.js`). Um pedido só começa a procurar depois de o anterior da mesma categoria ter gravado:

1. A Ana envia o buraco. A fila está vazia e o pedido dela corre logo.
2. O Bruno envia o mesmo buraco e fica à espera que o da Ana acabe.
3. A Ana não encontra semelhantes e cria a ocorrência 1.
4. O Bruno procura, encontra a 1 a 4 m e reforça-a. Fica com 2 comunicações.

A fila é por categoria porque um semáforo nunca se junta a um buraco, por isso não precisam de esperar um pelo outro. O reforço por id (`POST /v1/ocorrencias/{id}/reforcos`) não precisa da fila: é um só `updateOne` com as condições no filtro, e o MongoDB garante que só um de dois pedidos iguais o consegue fazer.

Isto só funciona com um processo Node. Com vários servidores, cada um tinha a sua fila e o problema voltava.

**Idempotência.** A `Idempotency-Key` identifica a intenção do cidadão, não cada envio. O dispositivo gera-a quando a comunicação entra na fila e reutiliza-a em todas as tentativas. Quando a resposta se perde, a repetição com a mesma chave e o mesmo corpo recebe a resposta guardada, com `Idempotent-Replayed: true`, sem criar outra ocorrência nem somar outra comunicação. A resposta só fica guardada depois de o pedido ter sucesso. Um `400` ou um `503` não ficam presos à chave, e a repetição seguinte é tratada como um pedido normal. A mesma chave com outro corpo indica um erro do cliente, por isso o servidor responde `409` em vez de escolher um dos corpos. As chaves são guardadas por cidadão, para que chaves iguais em dispositivos diferentes não colidam.

**`ja-comunicada` e idempotência.** As duas proteções são diferentes. A idempotência trata a repetição do mesmo envio. `ja-comunicada` trata o mesmo cidadão a comunicar outra vez o mesmo problema, já com uma chave nova: o servidor encontra a ocorrência, vê que o cidadão já a comunicou e não sobe o contador.

**Cursor.** O cursor devolvido é o valor atual do contador `versao` do servidor. Cada criação, reforço ou mudança de estado recebe um número maior do que todos os anteriores. Assim, `alteracoes?desde=<cursor>` devolve só o que mudou depois, e repetir com o mesmo cursor devolve as mesmas alterações, sem perder nenhuma. Usar `atualizadaEm` falharia com duas alterações no mesmo milissegundo ou com relógios diferentes.

Com MongoDB, a `versao` vem de um `findOneAndUpdate` com `$inc` no `Contador`, que é atómico, por isso duas alterações nunca têm o mesmo número. Há um pormenor: a versão é dada antes de a escrita acabar. Se a versão 6 ficar gravada antes da 5, um pull nesse momento devolvia o cursor 6 e o telemóvel nunca recebia a 5. Por isso o servidor só devolve como cursor a versão até onde já está tudo gravado (`versaoEstavel()`). Algumas versões ficam por usar, por exemplo num `ja-comunicada`, mas não faz mal porque o cursor só tem de crescer.

**Falhas simuladas.** O `503` é devolvido antes de qualquer processamento e não altera dados, por isso o cliente pode repetir o pedido depois dos 2 segundos indicados em `Retry-After`. A perda de resposta acontece depois de o pedido ser executado e guardado, que é o caso em que só a `Idempotency-Key` evita o duplicado.

### Categorias e raios

| Código        | Descrição              | Raio (m) | Justificação                                                                                  |
| ------------- | ---------------------- | -------- | --------------------------------------------------------------------------------------------- |
| `buraco`      | Buraco na via          | 15       | Valor do enunciado.                                                                           |
| `semaforo`    | Semáforo avariado      | 30       | Num cruzamento, cidadãos em esquinas diferentes comunicam o mesmo conjunto de semáforos.      |
| `iluminacao`  | Iluminação pública     | 20       | Fica abaixo da distância habitual entre candeeiros, para não juntar dois candeeiros vizinhos. |
| `sinalizacao` | Sinalização danificada | 20       | Um sinal é visto e fotografado de vários pontos da via.                                       |
| `outro`       | Outro problema         | 15       | O mesmo raio do `buraco`, por ser uma categoria genérica.                                     |

**Identificadores.** O contrato define `Ocorrencia.id` como inteiro (`/v1/ocorrencias/87`), por isso as ocorrências recebem um número sequencial. `crypto.randomUUID()` gera o identificador de cada comunicação (criação ou reforço), que regista o cidadão e a ocorrência.

## Evidência do sprint E2-02 (servidor com dados em memória)

Esta secção corresponde ao sprint E2-02, quando os dados ficavam em memória com cópia em `dados.json`. A partir do sprint E2-03 os dados estão em MongoDB: ver «Sprint E2-03».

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

| Rota                                  | Respostas obtidas                        | Onde                      |
| ------------------------------------- | ---------------------------------------- | ------------------------- |
| `GET /v1/categorias`                  | `200`                                    | Critério 2                |
| `POST /v1/ocorrencias`                | `201`, `200`, `400`, `401`, `409`, `503` | Critérios 3 a 9 e abaixo  |
| `POST /v1/ocorrencias/{id}/reforcos`  | `201`, `404`, `409`, `410`               | Critérios 7 e 10 e abaixo |
| `GET /v1/ocorrencias/semelhantes`     | `200`                                    | Abaixo                    |
| `GET /v1/ocorrencias?bbox=`           | `200`, `400`                             | Abaixo e critérios 8 e 11 |
| `GET /v1/ocorrencias/{id}/fotografia` | `200`, `404`                             | Abaixo                    |
| `GET /v1/ocorrencias/alteracoes`      | `200`                                    | Critério 10               |
| `PATCH /v1/admin/ocorrencias/{id}`    | `200`, `403`                             | Critério 10               |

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

## Sprint E2-03 · MongoDB e PWA offline-first

Os `curl` correm no Git Bash, na pasta `servidor` (no PowerShell o `curl` é outro comando e o JSON não chega bem ao servidor). **Antes dos `curl`, correr isto no terminal onde vão ser feitos** (as variáveis só existem nesse terminal; num terminal novo é preciso correr outra vez):

```bash
cd servidor   # a partir da raiz do repositório
U=http://localhost:3000
A=11111111-1111-4111-8111-111111111111
B=22222222-2222-4222-8222-222222222222
C=33333333-3333-4333-8333-333333333333
J='Content-Type: application/json'
T=<valor de ADMIN_TOKEN no .env>
```

Nas respostas cortámos o que não interessa com `…`. Os números das ocorrências nos «Observado» são de corridas diferentes, por isso não seguem uma ordem.

### Critério 1 · O servidor arranca ligado ao MongoDB, só com `express` e `mongoose` e sem ficheiro JSON

Os dados passaram para MongoDB, com Mongoose. A ligação vem de `MONGODB_URI` (está no `.env.exemplo`) e o `dados.json` deixou de existir. Os modelos estão em `modelos.js`:

- `Ocorrencia`: os campos do contrato e a lista `cidadaos` (quem comunicou ou reforçou). Esta lista não aparece nas respostas, porque o `toJSON` só devolve os campos do contrato.
- `Fotografia`: o JPEG em `Buffer`, separado da ocorrência.
- `ChaveIdempotencia`: chave, cidadão e resposta guardada.
- `Contador`: os contadores do `id` e da `versao`.

Comando:

```bash
node -e "console.log(Object.keys(require('./package.json').dependencies))"
```

Resultado:

```text
[ 'express', 'mongoose' ]
```

Comando:

```bash
ls
```

Resultado:

```text
geo.js  modelos.js  node_modules  package-lock.json  package.json  public  servidor.js
```

Comando:

```bash
node --env-file=.env servidor.js
```

Resultado:

```text
Ligação ao MongoDB estabelecida.
Reporta disponível em http://localhost:3000/
```

**Sem MongoDB o servidor não arranca**

Comando:

```bash
MONGODB_URI=mongodb://127.0.0.1:1/x PORT=3999 node servidor.js; echo "código de saída: $?"
```

Resultado:

```text
Erro ao ligar ao MongoDB (mongodb://127.0.0.1:1/x): connect ECONNREFUSED 127.0.0.1:1
código de saída: 1
```

### Critério 2 · T1 a T7 dão o mesmo que no sprint anterior e os dados sobrevivem a um reinício

Feitos com a base de dados ainda sem ocorrências, para os ids começarem em 1 (se a base já tiver dados, os ids e alguns resultados mudam). Para isso, o servidor foi arrancado com uma base nova:

```bash
MONGODB_URI=mongodb://127.0.0.1:27017/reporta-oral node --env-file=.env servidor.js
```

**T1 - Ana, buraco em (40.2810, -7.5040)**

Comando:

```bash
curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $A" -H "Idempotency-Key: bbbbbbbb-0000-4000-8000-000000000001" -d '{"categoria":"buraco","descricao":"Buraco fundo na faixa da direita","localizacao":{"lat":40.2810,"lng":-7.5040,"precisao":6}}'
```

Resultado:

```text
HTTP/1.1 201 Created
Location: /v1/ocorrencias/1
{"resultado":"criada","ocorrencia":{"id":1,…,"comunicacoes":1,…,"versao":1}}
```

**T2 - Bruno, 8 m ao lado**

Comando:

```bash
curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $B" -H "Idempotency-Key: bbbbbbbb-0000-4000-8000-000000000002" -d '{"categoria":"buraco","descricao":"Buraco grande junto ao passeio","localizacao":{"lat":40.281072,"lng":-7.5040,"precisao":5}}'
```

Resultado:

```text
HTTP/1.1 200 OK
Location: /v1/ocorrencias/1
{"resultado":"reforcada","ocorrencia":{"id":1,…,"comunicacoes":2,…,"versao":2}}
```

**T3 - Bruno outra vez, com outra chave**

Comando:

```bash
curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $B" -H "Idempotency-Key: bbbbbbbb-0000-4000-8000-000000000003" -d '{"categoria":"buraco","descricao":"Buraco grande junto ao passeio","localizacao":{"lat":40.281072,"lng":-7.5040,"precisao":5}}'
```

Resultado:

```text
HTTP/1.1 200 OK
{"resultado":"ja-comunicada","ocorrencia":{"id":1,…,"comunicacoes":2,…}}
```

**T4 - Carla, semáforo no mesmo sítio**

Comando:

```bash
curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $C" -H "Idempotency-Key: bbbbbbbb-0000-4000-8000-000000000004" -d '{"categoria":"semaforo","descricao":"Semaforo apagado no cruzamento","localizacao":{"lat":40.281072,"lng":-7.5040,"precisao":5}}'
```

Resultado:

```text
HTTP/1.1 201 Created
Location: /v1/ocorrencias/2
```

**T5 - o T2 outra vez, com a mesma chave**

Comando:

```bash
curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $B" -H "Idempotency-Key: bbbbbbbb-0000-4000-8000-000000000002" -d '{"categoria":"buraco","descricao":"Buraco grande junto ao passeio","localizacao":{"lat":40.281072,"lng":-7.5040,"precisao":5}}'
```

Resultado:

```text
HTTP/1.1 200 OK
Idempotent-Replayed: true
{"resultado":"reforcada","ocorrencia":{"id":1,…,"comunicacoes":2,…}}
```

**T5 - mesma chave do T2 mas com outra descrição**

Comando:

```bash
curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $B" -H "Idempotency-Key: bbbbbbbb-0000-4000-8000-000000000002" -d '{"categoria":"buraco","descricao":"Outra descricao para o buraco","localizacao":{"lat":40.281072,"lng":-7.5040,"precisao":5}}'
```

Resultado:

```text
HTTP/1.1 409 Conflict
```

**T6 - resolver a 1 e depois a Carla tenta reforçar**

Comando:

```bash
curl -si -X PATCH $U/v1/admin/ocorrencias/1 -H "$J" -H "X-Admin-Token: $T" -d '{"estado":"resolvida"}'
```

Resultado:

```text
HTTP/1.1 200 OK
{"id":1,…,"estado":"resolvida",…,"versao":5}
```

Comando:

```bash
curl -si -X POST $U/v1/ocorrencias/1/reforcos -H "$J" -H "X-Cidadao: $C" -H "Idempotency-Key: bbbbbbbb-0000-4000-8000-000000000006" -d '{}'
```

Resultado:

```text
HTTP/1.1 410 Gone
```

**T7 - alterações do Bruno desde 0 e depois desde o cursor**

Comando:

```bash
curl -s "$U/v1/ocorrencias/alteracoes?desde=0" -H "X-Cidadao: $B"
```

Resultado:

```text
{"alteracoes":[{"id":1,…,"estado":"resolvida",…,"versao":5}],"cursor":6}
```

Comando:

```bash
curl -s "$U/v1/ocorrencias/alteracoes?desde=6" -H "X-Cidadao: $B"
```

Resultado:

```text
{"alteracoes":[],"cursor":6}
```

Dá o mesmo que no sprint anterior. O cursor é 6 e não 5 porque o T3 e o T6 também gastaram um número de versão sem o usar.

Depois de reiniciar o servidor (Ctrl+C e outra vez `MONGODB_URI=mongodb://127.0.0.1:27017/reporta-oral node --env-file=.env servidor.js`, com a mesma base; sem o `MONGODB_URI` o servidor usava a base do `.env`) a ocorrência continua lá:

Comando:

```bash
curl -s "$U/v1/ocorrencias/alteracoes?desde=0" -H "X-Cidadao: $B"
```

Resultado:

```text
{"alteracoes":[{"id":1,…,"estado":"resolvida","comunicacoes":2,…}],"cursor":6}
```

### Critério 3 · Dois `POST` ao mesmo tempo do mesmo buraco dão uma só ocorrência com 2 comunicações

O `&` faz os dois `curl` saírem ao mesmo tempo e o `wait` espera pelos dois.

Comando:

```bash
D=44444444-4444-4444-8444-444444444444
curl -s -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $C" -d '{"categoria":"buraco","descricao":"Buraco na rotunda, lado norte","localizacao":{"lat":40.2900,"lng":-7.5100,"precisao":5}}' & \
  curl -s -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $D" -d '{"categoria":"buraco","descricao":"Buraco na rotunda, lado norte","localizacao":{"lat":40.29004,"lng":-7.5100,"precisao":5}}' & wait
```

Resultado:

```text
{"resultado":"criada","ocorrencia":{"id":3,…,"comunicacoes":1,…}}
{"resultado":"reforcada","ocorrencia":{"id":3,…,"comunicacoes":2,…}}
```

Comando:

```bash
curl -s "$U/v1/ocorrencias?bbox=-7.511,40.289,-7.509,40.291"
```

Resultado:

```text
[{"id":3,…,"comunicacoes":2,…}]
```

Só existe a ocorrência 3. Isto funciona por causa da fila por categoria explicada no «Antes de avançar» da 4.2.

### Critério 4 · Dois reforços ao mesmo tempo do mesmo cidadão contam uma vez, e as versões nunca se repetem

**A Ana reforça a 3 duas vezes ao mesmo tempo**

Comando:

```bash
curl -s -X POST $U/v1/ocorrencias/3/reforcos -H "$J" -H "X-Cidadao: $A" -H "Idempotency-Key: cccccccc-0000-4000-8000-000000000001" -d '{}' & \
  curl -s -X POST $U/v1/ocorrencias/3/reforcos -H "$J" -H "X-Cidadao: $A" -H "Idempotency-Key: cccccccc-0000-4000-8000-000000000002" -d '{}' & wait
```

Resultado:

```text
{"resultado":"reforcada","ocorrencia":{"id":3,…,"comunicacoes":3,…}}
{"resultado":"ja-comunicada","ocorrencia":{"id":3,…,"comunicacoes":3,…}}
```

**Dez cidadãos diferentes reforçam a 3 ao mesmo tempo**

Comando:

```bash
for i in 0 1 2 3 4 5 6 7 8 9; do curl -s -o /dev/null -w '%{http_code} ' -X POST $U/v1/ocorrencias/3/reforcos -H "$J" -H "X-Cidadao: 5555555$i-5555-4555-8555-555555555555" -d '{}' & done; wait
```

Resultado:

```text
201 201 201 201 201 201 201 201 201 201
```

Comando:

```bash
curl -s "$U/v1/ocorrencias?bbox=-7.511,40.289,-7.509,40.291"
```

Resultado:

```text
[{"id":3,…,"comunicacoes":13,…}]
```

O reforço é feito num só `updateOne`, com as condições "não está resolvida" e "este cidadão ainda não está na lista", `$inc` no contador e `$addToSet` do cidadão. Dos dois pedidos da Ana só um cumpre a condição. Os dez reforços contam todos (3 + 10 = 13). Cada alteração recebe a `versao` de um `findOneAndUpdate` com `$inc` no `Contador`, por isso duas alterações nunca têm o mesmo número.

### Critério 5 · As chaves de idempotência ficam na sua coleção, com TTL de 24 h, e continuam a funcionar depois de reiniciar

Comando:

```bash
node --env-file=.env -e "const m=require('mongoose');const {ChaveIdempotencia}=require('./modelos');m.connect(process.env.MONGODB_URI).then(async()=>{await ChaveIdempotencia.init();console.log(await ChaveIdempotencia.collection.indexes());await m.disconnect()})"
```

Resultado:

```text
[ { key: { _id: 1 }, … },
  { key: { cidadao: 1, chave: 1 }, unique: true, … },
  { key: { criadaEm: 1 }, expireAfterSeconds: 86400, … } ]
```

**Depois de reiniciar o servidor, o T2 outra vez**

Comando:

```bash
curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $B" -H "Idempotency-Key: bbbbbbbb-0000-4000-8000-000000000002" -d '{"categoria":"buraco","descricao":"Buraco grande junto ao passeio","localizacao":{"lat":40.281072,"lng":-7.5040,"precisao":5}}'
```

Resultado:

```text
HTTP/1.1 200 OK
Idempotent-Replayed: true
```

A chave só é gravada quando a operação corre bem. Se ao gravar der o erro `11000` (chave repetida), é porque outro pedido com a mesma chave chegou primeiro, e devolvemos a resposta que ficou guardada.

### Critério 6 · Instala-se no Chrome, abre em modo avião e comunica com fotografia e localização («Por enviar»)

Cenário (a): instalar no Chrome, pôr em modo avião, abrir a aplicação e comunicar um buraco com fotografia.

A página só grava em IndexedDB, na loja `pendentes`, e quem envia é o service worker. A fotografia é reduzida num `canvas` até 300 KB e fica na pendente como `Blob`. Para a localização:

- GPS: usa a precisão que o telemóvel dá;
- ponto no mapa: estimamos a precisão pelo zoom (cerca de 10 píxeis, uns 9 m no zoom 17);
- coordenadas escritas à mão: assumimos 50 m, para aparecer o aviso.

Se a precisão for pior do que o raio da categoria, aparece um aviso. Sem rede o mapa não aparece, mas pode escrever-se a latitude e a longitude.

Observado: sem rede, GPS com ±8 m, a fotografia ficou com 81 KB e a comunicação apareceu na lista como «⏳ Por enviar».

Nota (sprint E2-04): os cenários (a), (b), (d), (e), (f), (h) e (i) foram repetidos com a versão entregue, e as capturas desses cenários foram substituídas pelas novas. Estão em «Consolidação · Cenários (a) a (i) com a versão a entregar», com os passos para os repetir. Aqui ficam as observações deste sprint, com os números das ocorrências de então.

### Critério 7 · Nenhuma resposta de `/v1/` fica na Cache API

- No `install`, o service worker guarda a interface na cache `interface-v1` (HTML, CSS, JS, manifesto e ícones) e serve-a com cache-first.
- No `activate` apaga as caches antigas.
- Os pedidos a `/v1/` vão sempre à rede e nunca entram na cache. Os mosaicos do mapa e o Leaflet são network-only.

Em DevTools → Application → Cache Storage só deve aparecer a `interface-v1`, sem nenhum URL `/v1/`.

Observado: a única cache é a `interface-v1`, com `/`, `/index.html`, `/estilos.css`, `/app.js`, `/formulario.js`, `/bd.js`, `/sincronizacao.js`, `/manifest.webmanifest` e os dois ícones. Nenhum `/v1/`, mesmo depois de comunicar, pedir candidatas e sincronizar.

### Critério 8 · Com a aplicação fechada, a comunicação chega ao servidor quando a rede volta

Cenário (b): depois do critério 6, ainda sem rede, fechar a aplicação. Ligar a rede e ver com `curl` se a ocorrência chegou ao servidor. No Chrome, o browser dispara o evento `sync` (etiqueta `sincronizar-reporta`) mesmo sem a página aberta.

Observado: com a página ainda aberta, ao voltar a rede a comunicação passou a «Criada — n.º 1» e a fotografia ficou guardada no servidor. Com a aplicação fechada: no Chrome, com a caixa «Offline» do service worker marcada, a comunicação ficou «Por enviar (0 tentativas)». Fechámos o separador (a rede voltou) e, sem abrir a aplicação, o `curl` a `/v1/ocorrencias/alteracoes?desde=0` com o identificador do dispositivo já mostrava a ocorrência. Ao abrir a aplicação estava «Criada».

### Critério 9 · No Firefox a sincronização é feita pelo plano B, com backoff

O Firefox não tem Background Sync. A página manda `{ tipo: 'sincronizar' }` ao service worker ao abrir, quando volta a rede, quando o separador fica visível e depois de cada comunicação. Se falhar, tenta outra vez com `tempoDeEspera` (1 s, 2 s, 4 s… com alguma variação).

Cenário (g): no Firefox, com `SIMULAR_503=3`, comunicar algo e ver na consola os tempos entre tentativas.

Arrancar o servidor com a simulação (Git Bash; se já estiver ligado, Ctrl+C primeiro). O servidor responde `503` às 3 primeiras comunicações e depois volta ao normal:

Comando:

```bash
cd servidor   # a partir da raiz do repositório
SIMULAR_503=3 node --env-file=.env servidor.js
```

No fim, para voltar ao normal (Ctrl+C e depois):

Comando:

```bash
node --env-file=.env servidor.js
```

Observado (Firefox 161): `'SyncManager' in window` dá `false`. Na consola:

```text
[Plano B] Tentativa falhada (1). Próxima tentativa em 1226 ms.
[Plano B] Tentativa falhada (2). Próxima tentativa em 1569 ms.
[Plano B] Tentativa falhada (3). Próxima tentativa em 2891 ms.
```

A lista mostrou «Por enviar» com 1, 2 e 3 tentativas e à 4.ª ficou «Criada». Os tempos não são 1, 2 e 4 s certos por causa da variação (70 % a 130 %).

![Por enviar com 2 tentativas](capturas/g-tentativas.png)

![Criada depois da 4.ª tentativa](capturas/g-criada.png)

### Critério 10 · Com rede, outro cidadão vê a candidata; «É esta» sobe o contador e «É outra» cria uma nova

Antes de gravar, a página pede `GET /v1/ocorrencias/semelhantes` (com 3 s de limite) e mostra as candidatas. «É esta» cria uma pendente de reforço; «É outra» cria uma pendente de ocorrência com a candidata em `recusadas`.

Cenário (c): no Firefox, com rede e outro cidadão, comunicar o mesmo buraco e escolher «É esta».

Observado: apareceu a candidata n.º 1 a 6 m, com a fotografia. Depois de «É esta» ficou «Juntada à n.º 1 (2 comunicações)».

![Candidata sugerida](capturas/c-candidata.png)

![Candidata e contador depois de «É esta»](capturas/c-e-esta.png)

Cenário (e): com rede, escolher «É outra». Deve nascer uma ocorrência nova.

Observado: apareceu a candidata n.º 1 a 4 m. Depois de «É outra» ficou «Criada — n.º 2».

### Critério 11 · Sem rede, um problema que já existe termina em «Juntada à n.º …»

Cenário (d): igual ao (c) mas sem rede. Quando sincroniza deve ficar «Juntada à n.º …».

Exemplo: a pendente 4 foi enviada sem rede e o servidor juntou-a à 87, que já estava no telemóvel. O `confirmarPendente` faz numa só transação:

1. apaga a pendente 4;
2. grava em `minhas` `{ idLocal: 4, ocorrenciaId: 87, resultado: 'reforcada' }`;
3. grava a ocorrência 87 com o contador novo.

Tem de ser uma só transação porque o service worker pode ser parado a meio. Se ficasse só a primeira escrita, a comunicação desaparecia da lista. Se ficasse só a segunda, aparecia duas vezes e voltava a ser enviada. Assim ou ficam as três ou nenhuma.

Observado: sem rede ficou «Por enviar». Quando a rede voltou passou a «Juntada à n.º 1 (3 comunicações)». No IndexedDB, `minhas` tem `{ idLocal: 1, ocorrenciaId: 1, resultado: 'reforcada' }`, `pendentes` ficou vazia e `ocorrencias` tem a n.º 1.

### Critério 12 · Com a resposta perdida, o reforço é repetido com `Idempotent-Replayed: true` e o contador sobe uma vez

Com `curl`, arrancando o servidor com `SIMULAR_PERDA_RESPOSTA=1 SIMULAR_503=2 node --env-file=.env servidor.js` (o que se põe antes do `node` ganha ao `.env`).

Arrancar o servidor (Git Bash; Ctrl+C primeiro se já estiver ligado):

Comando:

```bash
cd servidor   # a partir da raiz do repositório
SIMULAR_PERDA_RESPOSTA=1 SIMULAR_503=2 node --env-file=.env servidor.js
```

Noutro terminal Git Bash, criar as variáveis antes do `curl`:

Comando:

```bash
U=http://localhost:3000
J='Content-Type: application/json'
```

A ocorrência tem de existir e estar aberta (aqui era a 3). O mesmo comando foi corrido 4 vezes seguidas:

Comando:

```bash
curl -si -X POST $U/v1/ocorrencias/3/reforcos -H "$J" -H "X-Cidadao: 66666666-6666-4666-8666-666666666666" -H "Idempotency-Key: dddddddd-0000-4000-8000-000000000001" -d '{}'
```

Resultado:

```text
HTTP/1.1 503 Service Unavailable        (1.ª e 2.ª vez)
curl: (52) Empty reply from server      (3.ª vez: o reforço foi feito mas a resposta perdeu-se)
HTTP/1.1 201 Created                    (4.ª vez)
Idempotent-Replayed: true
```

A `Idempotency-Key` é criada quando a pendente é gravada, e não no envio, por isso todas as tentativas levam a mesma.

Cenário (f): no browser, com `SIMULAR_PERDA_RESPOSTA=1`, fazer um reforço. No Network do service worker: a 1.ª tentativa falha e a 2.ª tem `Idempotent-Replayed: true`.

Observado: no Chrome foi o próprio browser que repetiu o `POST` logo a seguir, porque a ligação caiu sem resposta. O pedido do service worker levou a mesma `Idempotency-Key` e a resposta foi `201` com `Idempotent-Replayed: true`. A lista ficou «Juntada à n.º 4 (2 comunicações)» e no servidor a n.º 4 tem 2 comunicações (a de quem criou e esta), ou seja, só contou uma vez.

### Critério 13 · Uma falha de rede ou um `5xx` nunca apaga uma pendente; um `400`/`409`/`410` marca erro e a sincronização continua

O `executarSincronizacao()` envia as pendentes uma a uma, por ordem de `idLocal`:

- `201` ou `200`: `confirmarPendente`;
- `400`, `404`, `409` ou `410`: marca erro e passa à seguinte;
- `401`: pára sem erro;
- `5xx`, falha de rede ou outra resposta: pára com erro e não apaga nada.

Se a fila ficar vazia, faz o pull. No fim avisa as páginas abertas por `postMessage`.

No cenário (g) a pendente fica na lista com as tentativas a subir enquanto dá `503`. No cenário (i), com duas pendentes, a primeira fica com erro `410` e a segunda é enviada na mesma.

Como testar (Chrome: janela normal = cidadão A, janela anónima = cidadão B; servidor com a base vazia):

1. A: comunicar um buraco em `40.5` / `-7.7` → «Criada — n.º 1».
2. B (Ctrl+Shift+N, F5): comunicar um buraco em `40.50003` / `-7.7` → aparece a candidata n.º 1. Não escolher ainda.
3. B: F12 → Application → Service workers → marcar **Offline**. Carregar em «É esta» (1.ª pendente) e comunicar outro buraco em `40.54` / `-7.74` (2.ª pendente). Ficam as duas «Por enviar».
4. Resolver a n.º 1:

Comando (Git Bash, com as variáveis do início da secção):

```bash
curl -si -X PATCH $U/v1/admin/ocorrencias/1 -H "$J" -H "X-Admin-Token: $T" -d '{"estado":"resolvida"}'
```

Resultado:

```text
HTTP/1.1 200 OK
```

5. B: desmarcar **Offline** (se for preciso, carregar em «Sincronizar»). A 1.ª fica com erro `410` e a 2.ª fica «Criada».

Observado: no (g) a pendente ficou na lista durante os três `503` (1, 2 e 3 tentativas) e só saiu quando foi criada.

Para o `410` com duas pendentes: com rede, apareceu a candidata n.º 1 e tirámos a rede antes de escolher «É esta» (1.ª pendente, um reforço). Ainda sem rede, comunicámos outro buraco noutro sítio (2.ª pendente). A 1.ª ficou com 2 tentativas falhadas por falta de rede e continuou na lista; a 2.ª ficou com 0, porque a sincronização parou logo na 1.ª.

Depois fizemos `PATCH` da n.º 1 para `resolvida` e voltámos a ligar a rede. A 1.ª ficou «✕ Erro: A ocorrência foi resolvida e já não aceita reforços.» e a 2.ª foi enviada na mesma: «Criada — n.º 2».

### Critério 14 · Um reforço sem rede de uma ocorrência entretanto resolvida dá `410` e o cidadão pode comunicá-la como nova

Cenário (i): com rede, pedir as candidatas; tirar a rede e escolher «É esta»; resolver essa ocorrência com `PATCH`; voltar a ligar a rede. A pendente fica «Erro: A ocorrência foi resolvida…» e aparece o botão «Comunicar como nova ocorrência».

Como testar: a seguir aos passos do critério 13, na janela B, carregar em «Comunicar como nova ocorrência» na pendente com erro → fica «Criada», com os mesmos dados.

Observado: sem rede ficou «Por enviar» como reforço da n.º 3. Depois do `PATCH` e com a rede de volta ficou «✕ Erro: A ocorrência foi resolvida e já não aceita reforços.» com o botão. Ao carregar no botão ficou «Criada — n.º 4».

### Critério 15 · Um `PATCH` para `resolvida` aparece na vista sem recarregar

A página pede uma sincronização de 30 em 30 segundos enquanto está visível, e também quando ganha foco. O pull traz a ocorrência com o estado novo e a lista é atualizada.

Cenário (h): fazer `PATCH` de uma ocorrência do cidadão para `resolvida` e ver o estado mudar sem recarregar.

Como testar: com a janela B aberta e visível (por exemplo a n.º 2 do critério 13, «Aberta»), resolver essa ocorrência e não recarregar a página.

Comando (Git Bash, com as variáveis do início da secção):

```bash
curl -si -X PATCH $U/v1/admin/ocorrencias/2 -H "$J" -H "X-Admin-Token: $T" -d '{"estado":"resolvida"}'
```

Resultado:

```text
HTTP/1.1 200 OK
```

Em até 30 s, ou logo ao clicar na janela, a etiqueta passa de «Aberta» a «Resolvida».

Observado: com a página aberta, o `PATCH` da n.º 1 para `resolvida` deu `200` e a etiqueta passou de «Aberta» para «Resolvida» sem recarregar (desta vez apareceu logo ao fim de 1 s; no máximo são 30 s).

### Critério 16 · `bd.js` funciona na página e no service worker, e o cliente não usa bibliotecas

Comando:

```bash
grep -nE "window|document|localStorage" public/bd.js public/sincronizacao.js
```

Resultado:

```text
(sem resultados)
```

Comando:

```bash
grep -rnE "importScripts|<script" public/
```

Resultado:

```text
public/index.html:16:    <script        (Leaflet)
public/index.html:21:    <script src="/bd.js"></script>
public/index.html:22:    <script type="module" src="/app.js"></script>
public/sw.js:1:importScripts('/bd.js', '/sincronizacao.js');
```

As funções do `bd.js` só resolvem a Promise no `complete` da transação, que é quando os dados estão mesmo gravados. Não usamos Workbox, `idb`, Dexie nem localForage; a única biblioteca é o Leaflet, para o mapa.

Observado (consola sem erros): num perfil limpo do Chrome e no Firefox não apareceu nenhum erro durante os cenários. Os avisos do Chrome sobre o manifesto («Richer PWA install UI…») só dizem que faltam imagens de ecrã para a janela de instalação.

### Critério 17 · Cenários e tabela de gatilhos

Os cenários (a) a (i) estão nos critérios 6 a 15. A tabela de gatilhos:

| Gatilho                                          | Chrome                                            | Firefox                                     | Quem sincroniza | Resultado no servidor               |
| ------------------------------------------------ | ------------------------------------------------- | ------------------------------------------- | --------------- | ----------------------------------- |
| comunicação com rede, sem semelhantes            | evento `sync`                                     | mensagem ao service worker                  | service worker  | `201` criada                        |
| comunicação com rede, «É esta»                   | evento `sync`                                     | mensagem ao service worker                  | service worker  | `201` reforçada                     |
| comunicação sem rede, com semelhante no servidor | o `sync` espera pela rede                         | volta a tentar quando há rede (`online`)    | service worker  | `200` reforçada, «Juntada à n.º …»  |
| a rede volta com a aplicação fechada             | o browser dispara o `sync` sozinho                | não envia; só quando a aplicação for aberta | service worker  | `201` ou `200`                      |
| `503` do servidor                                | o Chrome repete mais tarde (ou a página aos 30 s) | a página repete com 1 s, 2 s, 4 s…          | service worker  | nada muda; a pendente fica          |
| `410` num reforço                                | igual                                             | igual                                       | service worker  | nada muda; a pendente fica com erro |

## Sprint E2-04 · Entrada com o GitHub (4.6), consolidação e entrega

O cidadão continua a poder comunicar e reforçar sem conta, com o UUID do dispositivo em `X-Cidadao`, e agora também pode entrar com o GitHub. Com conta, o servidor faz de intermediário (backend for frontend): troca o código pelo token do GitHub, lê o identificador da conta e cria a sua própria sessão num cookie. O token do GitHub não sai do servidor.

As dependências passaram a ser `express`, `mongoose` e `jsonwebtoken`, esta só para assinar e verificar a sessão. Os pedidos ao GitHub usam o `fetch` do Node e os valores aleatórios usam o módulo `crypto`. Não usamos Passport nem openid-client. Os cookies são lidos à mão (`lerCookies` no `servidor.js`), porque o `cookie-parser` seria mais uma dependência.

Os `curl` desta secção correm no Git Bash, na pasta `servidor`, com as variáveis do início da secção do sprint E2-03 (`U`, `A`, `B`, `C`, `J` e `T`). As respostas têm os cabeçalhos que interessam e o corpo cortado com `…` quando é longo.

Onde está cada teste:

| O que se testa                                                                                               | Secção                                                                       |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| configuração do GitHub (`OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET` e URL de retorno)                           | 4.6 · Fornecedor e configuração                                              |
| `state`, `code_challenge` e `S256`; `state` alterado dá `400`; recusa no GitHub; `GET` e `DELETE /v1/sessao` | 4.6 · Identidade no servidor                                                 |
| pendentes anónimas criadas antes de entrar; «Sair» não apaga nada; nenhum token no browser                   | 4.6 · Identidade das pendentes no dispositivo                                |
| a mesma conta em dois browsers                                                                               | 4.6 · Cenário (j)                                                            |
| sessão expirada com pendentes na fila                                                                        | 4.6 · Sessão expirada com pendentes na fila                                  |
| Network, cookie de sessão e `document.cookie`                                                                | 4.6 · Capturas do pedido ao GitHub e do cookie de sessão                     |
| contrato OpenAPI                                                                                             | Consolidação · Contrato                                                      |
| T1 a T7                                                                                                      | Consolidação · T1 a T7 (os comandos estão no critério 2 do sprint E2-03)     |
| cenários (a) a (i) e tabela de gatilhos                                                                      | Consolidação · Cenários (a) a (i) com a versão a entregar                    |
| `navigator.storage.persist()`, acessibilidade e Lighthouse                                                   | Consolidação · `navigator.storage.persist()` e Consolidação · Acessibilidade |
| vídeo com os cenários (b), (d) e (f)                                                                         | Entrega                                                                      |
| arranque do zero e clone limpo                                                                               | Arranque do zero e Entrega                                                   |

### 4.6 · Fornecedor e configuração

O fornecedor é o GitHub. Para o configurar:

1. No GitHub, abrir Settings → Developer settings → OAuth Apps → New OAuth App.
2. Preencher:
   - Application name: `Reporta`;
   - Homepage URL: `http://localhost:3000`;
   - Authorization callback URL: `http://localhost:3000/v1/auth/github/retorno`.
3. Carregar em «Register application». Copiar o Client ID. Em «Generate a new client secret», copiar o segredo, que só aparece uma vez.
4. Preencher no `servidor/.env` (feito a partir do `.env.exemplo`):

| Variável              | Valor                                                                                                                       |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `OAUTH_CLIENT_ID`     | o Client ID da OAuth App                                                                                                    |
| `OAUTH_CLIENT_SECRET` | o segredo do passo 3                                                                                                        |
| `OAUTH_URL_RETORNO`   | `http://localhost:3000/v1/auth/github/retorno`, igual ao Authorization callback URL (o GitHub recusa outro)                 |
| `SESSAO_SEGREDO`      | um valor aleatório e longo, por exemplo o que dá `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `SESSAO_MINUTOS`      | a duração da sessão, em minutos (`10080` são 7 dias; no ensaio da sessão expirada usámos `2`)                               |

5. Reiniciar o servidor e abrir `http://localhost:3000`. Não usar `http://127.0.0.1:3000`. Os cookies são guardados por nome de anfitrião e o GitHub devolve o browser a `localhost`, por isso o cookie temporário criado em `127.0.0.1` não chegava ao retorno e a entrada dava `400`.

Sem as quatro primeiras variáveis, a aplicação funciona só sem conta. «Entrar com GitHub» volta à página com a mensagem «A entrada com conta não está configurada neste servidor.» (`/?entrada=indisponivel`).

Não pedimos nenhum `scope`. Sem `scope`, o GitHub só dá acesso aos dados públicos da conta, e só precisamos do identificador numérico (`id`) e do nome.

Os cookies têm `Secure` e funcionam em `http://localhost` porque o Chrome e o Firefox tratam `localhost` como origem segura. Fora de `localhost` é preciso HTTPS.

### 4.6 · Fluxo Authorization Code com PKCE

1. «Entrar com GitHub» é uma ligação normal para `/v1/auth/github/inicio`. O browser navega (não é um `fetch`) e o service worker não interfere, porque deixa passar tudo o que começa por `/v1/`.
2. Em `inicio`, o servidor gera com `crypto.randomBytes` o `state` (16 bytes) e o `code_verifier` (32 bytes, 43 caracteres em base64url). Calcula `code_challenge = BASE64URL(SHA-256(code_verifier))`.
   - Guarda `state.code_verifier` no cookie `oauth` (HttpOnly, Secure, SameSite=Lax, `Path=/v1/auth`, 10 minutos).
   - Responde `302` para `https://github.com/login/oauth/authorize` com `response_type=code`, `client_id`, `redirect_uri`, `state`, `code_challenge` e `code_challenge_method=S256`.
   - O `code_verifier` não vai para o GitHub; só vai o hash.
3. O GitHub pede ao cidadão que autorize. Depois devolve o browser a `/v1/auth/github/retorno?code=…&state=…`, ou a `?error=access_denied&state=…` se o cidadão recusar.
4. Em `retorno`, o servidor apaga logo o cookie `oauth`, que só serve para uma tentativa, e compara o `state` da query com o do cookie.
   - Se faltar um dos dois ou forem diferentes, responde `400 STATE_INVALIDO` e não cria sessão.
   - Com `error=access_denied`, volta a `/?entrada=recusada` e a página mostra «A entrada com o GitHub foi cancelada. Pode continuar a comunicar sem conta.».
   - Outros erros vão para `/?entrada=falhou`. Nenhum destes casos dá `500`.
5. Com o `state` certo, o servidor faz `POST https://github.com/login/oauth/access_token` com `client_id`, `client_secret`, `code`, `redirect_uri` e `code_verifier`. O GitHub só devolve o token se `SHA-256(code_verifier)` for igual ao `code_challenge` do passo 2.
   - Com o token, o servidor pede `GET https://api.github.com/user` e fica com o `id` e o nome.
   - O token só existe dentro da função `obterContaDoFornecedor`: não é guardado nem enviado ao browser.
6. O servidor cria o cookie `sessao` (HttpOnly, Secure, SameSite=Lax, `Path=/`) com um JWT assinado com `SESSAO_SEGREDO` (HS256). O JWT tem `sub: "github:<id>"`, o fornecedor, o nome e a expiração (`exp`).
   - Responde `302` para `/`.
   - A página arranca de novo, pede `GET /v1/sessao` e pede o `sync`.

### 4.6 · O que `state` e `code_verifier` evitam

**`state`: entrada forjada (CSRF no retorno).** Sem `state`, um atacante podia começar uma entrada com a sua conta do GitHub, parar antes do retorno e levar a vítima a abrir `…/retorno?code=<código do atacante>`, por exemplo com uma ligação noutro site. A vítima ficava com sessão na conta do atacante sem dar por isso. As comunicações seguintes, com fotografias e localização, ficavam nessa conta, onde o atacante as via.

Com `state`, o retorno só é aceite se trouxer o mesmo valor que está no cookie `oauth` do browser que começou a entrada. O browser da vítima não tem esse cookie e a resposta é `400`.

**`code_verifier`: código intercetado.** O código vai no URL do retorno, por isso pode ficar no histórico do browser ou nos registos de um proxy, ou ser apanhado por outra aplicação. Quem o tiver não consegue trocá-lo pelo token sem o `code_verifier`, que nunca saiu do servidor. O GitHub só recebeu o `code_challenge`, e do hash não se chega ao valor original.

**Porquê `SameSite=Lax` e não `Strict`.** O regresso do GitHub é uma navegação vinda de outro site. Com `Strict`, o browser não enviava o cookie `oauth` no retorno e todas as entradas davam `400`. `Lax` envia os cookies nas navegações `GET` de topo, mas não nos `POST` nem nos `fetch` vindos de outros sites, por isso outro site não consegue comunicar nem reforçar em nome da conta.

### 4.6 · Identidade no servidor

`exigirCidadao` identifica o cidadão por esta ordem:

1. cookie `sessao` com um JWT válido → a conta (`github:<id>`);
2. sem cookie `sessao` → `X-Cidadao`, como antes;
3. cookie `sessao` com a assinatura errada ou expirado → `401 SESSAO_INVALIDA`.

A conta fica onde antes ficava o UUID: na lista `cidadaos` da `Ocorrencia` e no campo `cidadao` da `ChaveIdempotencia`. Assim, os reforços, o `ja-comunicada` e as chaves de idempotência passam a contar por conta. `GET /v1/ocorrencias/alteracoes` devolve à conta o que ela comunicou ou reforçou em qualquer dispositivo. Os modelos não mudaram, porque o cidadão já era um texto.

**Início da entrada** (com `OAUTH_CLIENT_ID` e `OAUTH_CLIENT_SECRET` preenchidos; no resultado, o `client_id` aparece como `<OAUTH_CLIENT_ID>`)

Comando:

```bash
curl -si $U/v1/auth/github/inicio
```

Resultado:

```text
HTTP/1.1 302 Found
Set-Cookie: oauth=Qo8-GPoaD5upCqF3PnEmgA.wwiMnjJp_003yEymzDSxIgErfTvGXw1EalX6pnU-oN8; Max-Age=600; Path=/v1/auth; Expires=…; HttpOnly; Secure; SameSite=Lax
Cache-Control: no-store
Location: https://github.com/login/oauth/authorize?response_type=code&client_id=<OAUTH_CLIENT_ID>&redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fv1%2Fauth%2Fgithub%2Fretorno&state=Qo8-GPoaD5upCqF3PnEmgA&code_challenge=N7UcVNgy-k2d75D9XEM8w2U3ImYqFTZVzdFKHLWGrcM&code_challenge_method=S256
```

O cookie tem `state.code_verifier`. Para confirmar que o `code_challenge` é o SHA-256 do `code_verifier` (o valor depois do ponto):

Comando:

```bash
node -e "console.log(require('crypto').createHash('sha256').update('wwiMnjJp_003yEymzDSxIgErfTvGXw1EalX6pnU-oN8').digest('base64url'))"
```

Resultado:

```text
N7UcVNgy-k2d75D9XEM8w2U3ImYqFTZVzdFKHLWGrcM
```

**Retorno sem o cookie (como num browser que não começou a entrada) e com o `state` alterado**

Comando:

```bash
O='Qo8-GPoaD5upCqF3PnEmgA.wwiMnjJp_003yEymzDSxIgErfTvGXw1EalX6pnU-oN8'   # valor do cookie oauth acima
curl -si "$U/v1/auth/github/retorno?code=abc&state=Qo8-GPoaD5upCqF3PnEmgA"
curl -si "$U/v1/auth/github/retorno?code=abc&state=outro" -H "Cookie: oauth=$O"
```

Resultado (igual nos dois):

```text
HTTP/1.1 400 Bad Request
Set-Cookie: oauth=; Path=/v1/auth; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax
Cache-Control: no-store
{"codigo":"STATE_INVALIDO","mensagem":"O pedido de entrada não é válido ou expirou. Volte a entrar a partir da aplicação."}
```

Não há `Set-Cookie: sessao=…`, ou seja, não foi criada sessão, e o cookie temporário é apagado.

Para repetir, pôr em `O` o valor do cookie `oauth` que o `curl` do início devolveu. Na recusa, abaixo, o `state` tem de ser a parte desse valor antes do ponto.

**Recusa no GitHub**

Comando:

```bash
curl -si "$U/v1/auth/github/retorno?error=access_denied&state=Qo8-GPoaD5upCqF3PnEmgA" -H "Cookie: oauth=$O"
```

Resultado:

```text
HTTP/1.1 302 Found
Set-Cookie: oauth=; Path=/v1/auth; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax
Cache-Control: no-store
Location: /?entrada=recusada
```

**Sessão**

Para testar com `curl` sem passar pelo GitHub, criámos JWT de ensaio com o mesmo `SESSAO_SEGREDO`, que é o que o servidor faz no passo 6. `S` é uma sessão válida durante 1 hora e `E` uma que expirou há um minuto:

```bash
S=$(node --env-file=.env -e "const jwt=require('jsonwebtoken');console.log(jwt.sign({sub:'github:1001',fornecedor:'github',nome:'Conta de ensaio'},process.env.SESSAO_SEGREDO,{expiresIn:'1h'}))")
E=$(node --env-file=.env -e "const jwt=require('jsonwebtoken');console.log(jwt.sign({sub:'github:1001',fornecedor:'github',nome:'Conta de ensaio',exp:Math.floor(Date.now()/1000)-60},process.env.SESSAO_SEGREDO))")
```

O que vai no cookie (o JWT é assinado, não cifrado, por isso só leva a conta, o nome e as datas):

Comando:

```bash
node -e "console.log(JSON.parse(Buffer.from(process.argv[1].split('.')[1],'base64url')))" "$S"
```

Resultado:

```text
{ sub: 'github:1001', fornecedor: 'github', nome: 'Conta de ensaio', iat: …, exp: … }
```

Comando:

```bash
curl -s $U/v1/sessao
curl -s $U/v1/sessao -H "Cookie: sessao=$S"
```

Resultado:

```text
{"autenticado":false}
{"autenticado":true,"fornecedor":"github","nome":"Conta de ensaio","conta":"github:1001"}
```

A resposta tem também `conta`. O dispositivo usa-a para marcar as pendentes criadas com a conta e para o cursor da conta. Está no contrato, no esquema `Sessao`.

Comando (sessão expirada):

```bash
curl -si $U/v1/sessao -H "Cookie: sessao=$E"
curl -si -X POST $U/v1/ocorrencias -H "$J" -H "Cookie: sessao=$E" -H "Idempotency-Key: cccccccc-0000-4000-8000-000000000004" -d '{"categoria":"buraco","descricao":"Buraco com a sessao expirada","localizacao":{"lat":40.30,"lng":-7.52,"precisao":5}}'
```

Resultado:

```text
HTTP/1.1 200 OK
Set-Cookie: sessao=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax
{"autenticado":false}

HTTP/1.1 401 Unauthorized
{"codigo":"SESSAO_INVALIDA","mensagem":"A sessão expirou ou não é válida. Entre de novo."}
```

Comando (sair):

```bash
curl -si -X DELETE $U/v1/sessao -H "Cookie: sessao=$S"
```

Resultado:

```text
HTTP/1.1 204 No Content
Set-Cookie: sessao=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax
Cache-Control: no-store
```

Comando:

```bash
node -e "console.log(Object.keys(require('./package.json').dependencies))"
```

Resultado:

```text
[ 'express', 'jsonwebtoken', 'mongoose' ]
```

### 4.6 · Identidade das pendentes no dispositivo

**Regra.** Cada pendente guarda, no campo `cidadao`, a identidade com que foi criada e é sempre enviada com essa identidade:

- com sessão, a pendente é criada com a conta. Sem rede, serve a última sessão conhecida, que a página guarda na loja `meta` (chave `sessao`) sempre que pede `GET /v1/sessao`;
- sem sessão, é criada com o UUID do dispositivo;
- o service worker envia as pendentes anónimas com `X-Cidadao` e `credentials: 'omit'`, para o cookie não ir junto, porque com ele o servidor usaria a conta;
- envia as da conta só com o cookie de sessão (`credentials: 'same-origin'`), sem `X-Cidadao`.

**Porquê.**

1. **As chaves de idempotência são guardadas por cidadão.** Imagine-se que a primeira tentativa de uma pendente anónima chega ao servidor, mas a resposta perde-se. Se a tentativa seguinte fosse com a conta, o servidor não encontrava a chave dessa conta e tratava o pedido como novo. Encontrava a ocorrência criada pela primeira tentativa, via que a conta ainda não a tinha comunicado e reforçava-a, e o contador subia duas vezes pela mesma comunicação. Com a identidade fixa, todas as tentativas usam a mesma chave do mesmo cidadão.
2. **A decisão foi tomada sem conta.** Quem comunicou anonimamente não escolheu associar essa comunicação à sua conta. Entrar depois não deve mudar o que já foi decidido.
3. **Pelo mesmo motivo, as pendentes da conta nunca são enviadas como anónimas.** Depois de «Sair» ou com a sessão expirada, esperam que a mesma conta volte a entrar.

A consequência é que, se a mesma pessoa comunicar o mesmo buraco uma vez sem conta e outra com conta, conta duas vezes. O servidor não tem como saber que são a mesma pessoa.

**Pull.** O service worker faz o pull do dispositivo com `cursor:<uuid>` e, se houver sessão, o da conta com `cursor:<conta>`, ambos em `meta`. A lista mostra, em cada comunicação, «Sem conta» ou «Conta GitHub».

Se uma pendente da conta estiver no início da fila e a sessão atual for de outra conta, o service worker pára como na sessão expirada. A pendente fica à espera que a conta com que foi criada volte a entrar.

Observado no Chrome, com uma sessão de ensaio como a dos `curl` acima, sem passar pelo GitHub:

- a pendente «Banco partido, comunicado antes de entrar», criada sem conta, ficou «⏳ Por enviar», com «Sem conta» ao lado da categoria. Depois de entrar, ficou «✓ Criada — n.º 4», ainda com «Sem conta». A ocorrência aparece nas alterações do UUID do dispositivo e não nas da conta;
- com conta, as comunicações ficaram «✓ Criada — n.º …», com «Conta GitHub» ao lado da categoria. No IndexedDB, as entradas de `minhas` guardam a identidade de cada uma, e `meta` tem `cursor:<uuid>` e `cursor:github:…`;
- `document.cookie` deu `""` com a sessão aberta. O cookie `sessao` é HttpOnly e a página não o lê;
- `meta` → `sessao` tem só `{ autenticado, fornecedor, nome, conta }`. Não há token do GitHub no IndexedDB, na Cache Storage (só ficheiros da interface) nem no `localStorage`, que a aplicação não usa;
- «Sair» mostrou «Saiu da conta. As comunicações por enviar e o histórico continuam neste dispositivo.», e as pendentes e o histórico ficaram na lista.

Observado depois, com a entrada real no GitHub (Chrome, perfil novo):

- o cabeçalho passou a mostrar «Conta: Joel Fernandes» e «Sair», e `document.cookie` deu `''`;
- comunicámos um buraco com a conta, que ficou «✓ Criada — n.º 1» com «Conta GitHub»;
- no MongoDB, a ocorrência tem `"cidadaos":["github:102598221"]` e a chave de idempotência tem `"cidadao":"github:102598221"`. Procurámos em todas as coleções um token do GitHub (`gho_…`) e não há nenhum;
- no IndexedDB:
  - `meta` → `sessao` tem `{ autenticado: true, fornecedor: 'github', nome: 'Joel Fernandes', conta: 'github:102598221' }`;
  - `meta` tem `cursor:<uuid do dispositivo>` e `cursor:github:102598221`;
  - `minhas` tem `{ idLocal: 1, ocorrenciaId: 1, resultado: 'criada', cidadao: 'github:102598221' }`;
- não há nenhum token nas lojas do IndexedDB. A Cache Storage só tem a `interface-v2`, sem URLs `/v1/`, e o `localStorage` está vazio.

### 4.6 · Cenário (j): a mesma conta em dois browsers

A ocorrência é criada por outro cidadão (`A`). Depois, a mesma conta reforça-a duas vezes com chaves diferentes, como fariam dois browsers.

Comando:

```bash
curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: $A" -H "Idempotency-Key: cccccccc-0000-4000-8000-000000000001" -d '{"categoria":"buraco","descricao":"Buraco na rua do mercado","localizacao":{"lat":40.29,"lng":-7.51,"precisao":5}}'
curl -si -X POST $U/v1/ocorrencias/3/reforcos -H "$J" -H "Cookie: sessao=$S" -H "Idempotency-Key: cccccccc-0000-4000-8000-000000000002" -d '{}'
curl -si -X POST $U/v1/ocorrencias/3/reforcos -H "$J" -H "Cookie: sessao=$S" -H "Idempotency-Key: cccccccc-0000-4000-8000-000000000003" -d '{}'
curl -s "$U/v1/ocorrencias/alteracoes?desde=0" -H "Cookie: sessao=$S"
```

Resultado:

```text
HTTP/1.1 201 Created
{"resultado":"criada","ocorrencia":{"id":3,…,"comunicacoes":1,…}}

HTTP/1.1 201 Created
{"resultado":"reforcada","ocorrencia":{"id":3,…,"comunicacoes":2,…,"versao":8}}

HTTP/1.1 200 OK
{"resultado":"ja-comunicada","ocorrencia":{"id":3,…,"comunicacoes":2,…,"versao":8}}

{"alteracoes":[{"id":3,…,"comunicacoes":2,…,"versao":8}],"cursor":9}
```

O contador subiu uma só vez, e a conta recebe a ocorrência nas alterações em qualquer dispositivo.

Como testar nos browsers:

1. Entrar com a mesma conta do GitHub em dois browsers (por exemplo, Chrome e Firefox, ou dois perfis do Chrome).
2. Criar um buraco com outro cidadão (o primeiro `curl` acima).
3. No primeiro browser, comunicar o mesmo buraco e escolher «É esta». Fica «✓ Juntada à n.º … (2 comunicações)», com «Conta GitHub» ao lado da categoria.
4. No segundo browser, fazer o mesmo. Fica «✓ Já tinha comunicado — n.º … (2 comunicações)».
5. Fazer `PATCH` da ocorrência para `resolvida` e, sem recarregar, esperar até 30 s com as duas páginas visíveis. Nos dois browsers a etiqueta passa a «Resolvida».

Observado com a entrada real no GitHub, em dois perfis do Chrome com a mesma conta. Cada perfil é um browser à parte, com os seus cookies, o seu IndexedDB e o seu UUID.

- O buraco n.º 4 foi criado por outro cidadão, sem conta.
- No primeiro browser, a candidata apareceu «A 1 m · 1 comunicação(ões)». Depois de «É esta», ficou «✓ Juntada à n.º 4 (2 comunicações)».
- No segundo browser, a candidata já mostrava «2 comunicação(ões)». Depois de «É esta», ficou «✓ Já tinha comunicado — n.º 4 (2 comunicações)».
- No servidor, a n.º 4 tem `"comunicacoes":2` e `"cidadaos":["33333333-…","github:102598221"]`: a conta contou uma só vez.

![A mesma conta em dois browsers: o contador sobe uma só vez](capturas/j-dois-browsers.png)

Depois do `PATCH` da n.º 4 para `resolvida`, as duas páginas passaram a «Resolvida» ao fim de 22 s, sem recarregar. Estavam abertas há 575 s e 155 s, ou seja, desde antes do `PATCH`.

![As duas páginas mostram «Resolvida» sem recarregar](capturas/j-resolvida.png)

A página só pede alterações de 30 em 30 s enquanto está visível. Com uma janela minimizada ou tapada por outras, a alteração só chega quando a janela volta a ficar visível ou ganha foco.

### 4.6 · Sessão expirada com pendentes na fila

Com um `401`, ou com uma pendente da conta sem sessão dessa conta, o service worker:

- pára a sincronização sem erro: o evento `sync` termina bem, por isso o Chrome não o volta a tentar;
- não apaga nem marca nenhuma pendente;
- avisa as páginas abertas com `{ tipo: 'sessao-expirada' }`.

A página não faz backoff. Mostra «A sessão terminou e há comunicações da conta por enviar. Entre de novo para as enviar; nada foi apagado.» e a ligação passa a «Entrar de novo». Depois da nova entrada, o retorno do GitHub recarrega a página e o arranque chama `pedirSync()`.

Como testar:

1. Arrancar o servidor com uma sessão de 2 minutos: `SESSAO_MINUTOS=2 node --env-file=.env servidor.js`.
2. Entrar com o GitHub. Aparecem «Conta: <nome>» e «Sair».
3. Em DevTools → Application → Service workers, marcar **Offline**. Comunicar um buraco. Fica «⏳ Por enviar», com «Conta GitHub» ao lado da categoria.
4. Esperar mais de 2 minutos, até a sessão expirar. Desmarcar **Offline** e carregar em «Sincronizar».
5. Aparece a mensagem e «Entrar de novo», e a pendente continua «Por enviar».
6. Carregar em «Entrar de novo». Como a aplicação já está autorizada, o GitHub volta logo e a pendente fica «Criada — n.º …».

O pedido dá `401`: `SESSAO_INVALIDA` se o cookie ainda lá estiver, ou `CIDADAO_EM_FALTA` se o browser já o tiver apagado (o `Max-Age` do cookie é igual à duração da sessão).

Observado no Chrome, com a entrada real no GitHub e o servidor arrancado com `SESSAO_MINUTOS=2`. Tirámos a rede à página e ao service worker, como a caixa **Offline** do DevTools:

- depois de entrar, o cookie `sessao` tinha 119 s de vida;
- sem rede, a comunicação ficou «⏳ Por enviar (0 tentativas)», com «Conta GitHub»;
- passados os 2 minutos, o browser apagou o cookie. Com a rede de volta, a página pediu `GET /v1/sessao` (`autenticado: false`) e o `sync`. O service worker parou sem erro e avisou a página;
- a página mostrou «A sessão terminou e há comunicações da conta por enviar. Entre de novo para as enviar; nada foi apagado.» e «Entrar de novo», e a pendente continuou «Por enviar»;
- `getTags()` do `SyncManager` deu `[]`, ou seja, não ficou nenhum `sync` à espera de nova tentativa, e no servidor ainda não havia nenhuma ocorrência com aquela descrição.

![Sessão expirada: «Entrar de novo» e a pendente continua por enviar](capturas/sessao-expirada.png)

Depois de «Entrar de novo», o GitHub devolveu logo o browser (a aplicação já estava autorizada). O arranque da página pediu o `sync` e a pendente ficou «✓ Criada — n.º 5». No servidor, a descrição aparece numa só ocorrência, a n.º 5, com `"comunicacoes":1` e `"cidadaos":["github:102598221"]`: chegou uma única vez e com a identidade da conta.

![Depois de entrar de novo, a pendente é enviada uma vez](capturas/sessao-reentrada.png)

### 4.6 · Capturas do pedido ao GitHub e do cookie de sessão

Tiradas no Chrome, com a entrada real no GitHub.

DevTools → Network, com «Keep log» (antes chamado «Preserve log») e o filtro `inicio`. O pedido a `/v1/auth/github/inicio` respondeu `302 Found`. O `Location` leva `response_type=code`, `client_id`, `redirect_uri`, `state`, `code_challenge` e `code_challenge_method=S256`. O `Set-Cookie` cria o cookie temporário `oauth` com `Max-Age=600; Path=/v1/auth; HttpOnly; Secure; SameSite=Lax`.

![Network: 302 para o GitHub com state e code_challenge](capturas/46-network-inicio.png)

DevTools → Application → Cookies → `http://localhost:3000`, depois de entrar. O cookie `sessao` tem `Path=/` e está marcado com HttpOnly, Secure e SameSite `Lax`. O valor é o JWT, que aparece cortado. O cookie temporário `oauth` já não existe, porque o retorno apagou-o.

![Cookie de sessão com HttpOnly, Secure e SameSite=Lax](capturas/46-cookie-sessao.png)

Consola, com a sessão aberta: `document.cookie` dá `''`. A página não consegue ler o cookie de sessão.

![document.cookie vazio com a sessão aberta](capturas/46-document-cookie.png)

### Consolidação · Contrato

O `reporta.openapi.yaml` continua na versão 1.0.0 e foi revisto contra o servidor final:

- saíram as respostas `501` e o componente `NaoImplementado`, que eram do sprint inicial;
- o exemplo do esquema `Erro` passou a ser um erro que existe (`OCORRENCIA_INEXISTENTE`);
- entrou o esquema de segurança `sessao` (cookie). Nas três operações protegidas (`POST /v1/ocorrencias`, `POST /v1/ocorrencias/{id}/reforcos` e `GET /v1/ocorrencias/alteracoes`) é uma alternativa a `cidadao` (`X-Cidadao`);
- a resposta `401` dessas operações passou a descrever também `SESSAO_INVALIDA`;
- entraram as operações `GET /v1/auth/github/inicio` (`302`), `GET /v1/auth/github/retorno` (`302`; `400` com o `state` inválido), `GET /v1/sessao` (`200` com o esquema `Sessao`) e `DELETE /v1/sessao` (`204`);
- o `400` do `PATCH` de administração, acrescentado no sprint anterior, mantém-se.

Validado no editor Swagger (https://editor.swagger.io, File → Import file), sem erros.

### Consolidação · T1 a T7 com o servidor final

Os mesmos comandos do critério 2 do sprint E2-03, com o servidor final (MongoDB e `jsonwebtoken`), numa base vazia:

| Teste                        | Resposta                                                                   |
| ---------------------------- | -------------------------------------------------------------------------- |
| T1                           | `201`, `criada`, id 1, `comunicacoes` 1, `versao` 1                        |
| T2                           | `200`, `reforcada`, id 1, `comunicacoes` 2, `versao` 2                     |
| T3                           | `200`, `ja-comunicada`, `comunicacoes` 2                                   |
| T4                           | `201`, `criada`, id 2 (`semaforo`), `versao` 4                             |
| T5, mesma chave e corpo      | `200`, `Idempotent-Replayed: true`, `reforcada`, `comunicacoes` 2          |
| T5, mesma chave, outro corpo | `409 CONFLITO_IDEMPOTENCIA`                                                |
| T6, `PATCH`                  | `200`, `resolvida`, `versao` 5                                             |
| T6, reforço                  | `410 OCORRENCIA_RESOLVIDA`                                                 |
| T7, `desde=0`                | `{"alteracoes":[{"id":1,…,"estado":"resolvida",…,"versao":5}],"cursor":6}` |
| T7, `desde=6`                | `{"alteracoes":[],"cursor":6}`                                             |

São os resultados do sprint anterior. Depois de reiniciar o servidor com a mesma base, a ocorrência 1 continua lá e a repetição do T2 continua a responder `200` com `Idempotent-Replayed: true`.

Para repetir:

1. No Git Bash, na pasta `servidor`, arrancar o servidor com uma base nova, para os ids começarem em 1: `MONGODB_URI=mongodb://127.0.0.1:27017/reporta-t1t7 node --env-file=.env servidor.js`. Para repetir outra vez, usar outro nome de base.
2. Noutro Git Bash, criar as variáveis do início da secção do sprint E2-03.
3. Correr os comandos do critério 2 desse sprint, pela ordem. Cada comando é uma só linha.

### Consolidação · Cenários (a) a (i) com a versão a entregar

O que mudou nesta versão e se vê nos cenários:

- o cabeçalho tem «Entrar com GitHub» (ou «Conta: <nome>» e «Sair»), e cada comunicação da lista mostra «Sem conta» ou «Conta GitHub»;
- a cache da interface passou a `interface-v2`, para os browsers que tinham a versão anterior receberem os ficheiros novos. O `activate` apaga a `interface-v1`;
- o service worker deixou de responder aos pedidos a `/v1/`: passam direto à rede, como antes, e assim as navegações da entrada no GitHub (`302` para outro site) não passam pelo service worker;
- um `401` passou a ser tratado como sessão expirada.

Observado no Chrome com esta versão: a página abre sem erros na consola e fica controlada pelo service worker. Comunicar com e sem conta dá «Criada». Em Cache Storage só há a `interface-v2`, sem nenhum URL `/v1/`.

Os cenários foram repetidos a 14/12/2026 no Chrome 158, numa base vazia e por esta ordem: (a), (b), (d), (e), (f), (h) e (i). O (c) e o (g) são no Firefox e ficam para o fim, para não mudarem os números dos outros. Os passos abaixo servem para os repetir. Os números das ocorrências são os que aparecem quando se começa com a base vazia e se segue esta ordem. As capturas que mudaram (todas as que mostram a lista, que agora tem a identidade de cada comunicação) foram substituídas em `capturas/`.

#### Preparação

1. **Servidor com uma base vazia.** No Git Bash, a partir da raiz do repositório:

   ```bash
   cd servidor
   MONGODB_URI=mongodb://127.0.0.1:27017/reporta-cenarios node --env-file=.env servidor.js
   ```

   O `MONGODB_URI` escrito antes do `node` ganha ao do `.env`. Para repetir tudo do início, usar outro nome de base (por exemplo `reporta-cenarios-2`).

2. **Variáveis para os `curl`.** Noutro Git Bash (este fica livre para os comandos):

   ```bash
   U=http://localhost:3000
   J='Content-Type: application/json'
   T=<valor de ADMIN_TOKEN no .env>
   ```

   Cada `curl` é uma só linha. No PowerShell, o `curl` é outro comando: escreve-se `curl.exe`, também numa só linha, por exemplo:

   ```powershell
   curl.exe -s "http://localhost:3000/v1/ocorrencias/alteracoes?desde=0" -H "X-Cidadao: <identificador do dispositivo>"
   ```

3. **Dois cidadãos no Chrome.** O cidadão A é uma janela normal. O B é outro perfil do Chrome (ou uma janela anónima, Ctrl+Shift+N). Cada um tem o seu IndexedDB e o seu identificador. Abrir `http://localhost:3000` nas duas janelas, lado a lado, e confirmar que aparece «Entrar com GitHub», ou seja, que estão sem conta (se aparecer «Sair», carregar em «Sair»). O identificador de cada cidadão está no rodapé, em «Identificador do dispositivo». É esse UUID que vai no `X-Cidadao`, e não um nome.

4. **Tirar a rede.** O servidor está no mesmo computador, por isso o modo de avião do Windows não serve: os pedidos a `localhost` continuam a passar. A rede tira-se nas DevTools (F12), em dois sítios:
   - Network → no menu «No throttling», escolher «Offline» (a página);
   - Application → Service workers → marcar «Offline» (o service worker).

   Para devolver a rede, desfazer os dois. Fechar as DevTools também devolve a rede.

5. **Fotografia e GPS.** Para a fotografia serve qualquer imagem do computador, por exemplo `C:\Windows\Web\Wallpaper\Windows\img0.jpg`. Para simular o GPS: DevTools → ⋮ → More tools → Sensors → Location, escrever a latitude e a longitude do passo e carregar em «Obter localização GPS». Também se podem escrever a latitude e a longitude nos campos. Nesse caso a precisão estimada é ±50 m e aparece um aviso, que não impede de comunicar.

Nos ensaios, a rede foi tirada à página e ao service worker como fazem as caixas «Offline» das DevTools. A localização do (a) foi simulada com ±8 m, e nos outros cenários as coordenadas foram escritas nos campos.

#### (a) Sem rede, comunicar com fotografia e localização: «Por enviar»

Na janela A:

1. Tirar a rede e recarregar (F5). A aplicação abre na mesma, servida pelo service worker, com «○ Sem rede (modo offline)». O mapa não aparece, e no lugar dele está o aviso de que se pode submeter com as coordenadas.
2. Comunicar um buraco: categoria «Buraco na via», descrição «Buraco grande junto à paragem do autocarro», uma fotografia e a localização 40.281 / -7.504.
3. Resultado: «Comunicação guardada localmente (Por enviar).» e, na lista, «⏳ Por enviar (0 tentativas)», com «Buraco na via · Sem conta».

Observado: a página abriu sem rede, com «Aplicação pronta (funciona com e sem ligação).». O GPS deu ±8 m e a fotografia ficou com 81 KB. A comunicação ficou «⏳ Por enviar (0 tentativas)», e no servidor as alterações do dispositivo continuavam vazias (`{"alteracoes":[],"cursor":0}`).

![(a) Sem rede: «Por enviar»](capturas/a-por-enviar.png)

#### (b) A rede volta com a aplicação fechada (está no vídeo)

A seguir ao (a), ainda sem rede:

1. Copiar o identificador do rodapé da janela A e guardá-lo no Git Bash: `D=<identificador do dispositivo>`.
2. Abrir um separador novo (Ctrl+T) e fechar o separador da aplicação. As DevTools fecham com ele e a rede volta. O separador novo serve para a janela não fechar, porque com a janela fechada o Chrome pode sair e o `sync` só corre quando voltar a abrir.
3. Sem abrir a aplicação, perguntar ao servidor:

   ```bash
   curl -s "$U/v1/ocorrencias/alteracoes?desde=0" -H "X-Cidadao: $D"
   ```

4. Resultado: a ocorrência n.º 1 já está no servidor. Ao abrir de novo a aplicação, a lista mostra «✓ Criada — n.º 1».

As alterações só trazem o que o cidadão desse identificador comunicou. Se a comunicação tiver sido feita com conta («Conta GitHub» na lista), não aparece com o UUID. Para ver todas as ocorrências abertas de uma zona, sem identificador: `curl -s "$U/v1/ocorrencias?bbox=-10,36,-6,43"` (oeste, sul, este, norte).

Observado: fechámos o separador da aplicação ainda sem rede, e o `curl` com o identificador continuou vazio. Depois devolvemos a rede ao service worker, com a aplicação fechada. Um segundo depois, o `curl` já mostrava:

```text
{"alteracoes":[{"id":1,"categoria":"buraco","descricao":"Buraco grande junto à paragem do autocarro",…,"temFotografia":true,"estado":"aberta","comunicacoes":1,…,"versao":1}],"cursor":1}
```

Não havia nenhuma página da aplicação aberta, por isso o envio só podia vir do service worker, com o evento `sync` disparado pelo Chrome. Ao abrir a aplicação, a lista mostrou «✓ Criada — n.º 1», «Aberta», com «Sem conta».

![(b) Depois de abrir a aplicação: «Criada — n.º 1»](capturas/b-criada.png)

#### (d) Sem rede, o mesmo problema: «Juntada à n.º …» (está no vídeo)

Na janela B (outro cidadão), com a aplicação já aberta com rede, para o service worker estar instalado:

1. Tirar a rede.
2. Comunicar um buraco em 40.28102 / -7.50402, a menos de 3 m da n.º 1, com a descrição «Buraco na faixa da direita, junto à paragem». Sem rede não há candidatas, e fica «⏳ Por enviar (0 tentativas)».
3. Devolver a rede. O Chrome dispara o `sync` e o servidor junta a comunicação à n.º 1, que está dentro do raio de 15 m.
4. Resultado: «✓ Juntada à n.º 1 (2 comunicações)».

Observado: sem rede, «⏳ Por enviar (0 tentativas)», com «Sem conta». Menos de um segundo depois de a rede voltar, ficou «✓ Juntada à n.º 1 (2 comunicações)». No servidor, a n.º 1 tem `"comunicacoes":2` e `"versao":2`.

![(d) Sem rede: «Por enviar»](capturas/d-por-enviar.png)

![(d) Com a rede de volta: «Juntada à n.º 1»](capturas/d-juntada.png)

#### (e) Com rede, «É outra»: nasce uma ocorrência nova

Na janela B, com rede:

1. Comunicar um buraco em 40.28109 / -7.504, «Outro buraco, do lado oposto da rua».
2. Aparece a candidata «Ocorrência n.º 1 · buraco», «A 10 m · 2 comunicação(ões)», com a fotografia do (a). Carregar em «É outra».
3. Resultado: «✓ Criada — n.º 2».

Observado: apareceu só a candidata n.º 1, a 10 m. Depois de «É outra», ficou «✓ Criada — n.º 2».

![(e) A candidata n.º 1](capturas/e-candidata.png)

![(e) Depois de «É outra»: «Criada — n.º 2»](capturas/e-e-outra.png)

#### (f) Resposta perdida: a 2.ª tentativa tem `Idempotent-Replayed: true` (está no vídeo)

1. No terminal do servidor, Ctrl+C e arrancar com a simulação:

   ```bash
   MONGODB_URI=mongodb://127.0.0.1:27017/reporta-cenarios SIMULAR_PERDA_RESPOSTA=1 node --env-file=.env servidor.js
   ```

   Com esta opção, o servidor grava cada comunicação, mas fecha a ligação sem responder à primeira tentativa de cada `Idempotency-Key`.
2. Abrir `chrome://inspect/#service-workers` e carregar em «inspect» no `http://localhost:3000/sw.js`. Abre as DevTools do service worker: separador Network.
3. Na janela A, com rede, comunicar um buraco em 40.28109 / -7.50401, «Buraco do lado oposto da rua, junto ao passeio». Aparecem as candidatas n.º 2 (a 1 m) e n.º 1 (a 10 m). Carregar em «É esta» na n.º 2.
4. No Network do service worker, o `POST /v1/ocorrencias/2/reforcos` falha sem resposta (`net::ERR_EMPTY_RESPONSE`), e a pendente fica «⏳ Por enviar (1 tentativa)». Se continuar «Por enviar», carregar em «Sincronizar».
5. Resultado: a 2.ª tentativa leva a mesma `Idempotency-Key` e a resposta é `201`, com `Idempotent-Replayed: true`. A lista mostra «✓ Juntada à n.º 2 (2 comunicações)».
6. Ctrl+C e arrancar outra vez o servidor sem a simulação (o comando da preparação).

Depois de reiniciar o servidor, a comunicação pode ficar «Por enviar (0 tentativas)» com rede. Acontece quando uma sincronização falhou enquanto o servidor estava parado: o Chrome adia a etiqueta durante uns minutos (ver a tabela de gatilhos). «Sincronizar» envia logo.

Observado: depois de «É esta», a pendente ficou «Por enviar (0 tentativas)», porque o Chrome estava a adiar a sincronização por causa do reinício do servidor. Carregámos duas vezes em «Sincronizar», e o service worker fez estas duas tentativas:

```text
POST /v1/ocorrencias/2/reforcos   Idempotency-Key: 13d0ded3-68e8-4c0f-a1f4-2e14762059d0   falhou: net::ERR_EMPTY_RESPONSE
POST /v1/ocorrencias/2/reforcos   Idempotency-Key: 13d0ded3-68e8-4c0f-a1f4-2e14762059d0   201, Idempotent-Replayed: true
```

Desta vez o Chrome não repetiu o `POST` sozinho, como no sprint anterior: depois da 1.ª tentativa, a pendente ficou «Por enviar (1 tentativa)» até ao segundo «Sincronizar». A lista ficou «✓ Juntada à n.º 2 (2 comunicações)». No servidor, a n.º 2 tem `"comunicacoes":2` (a de B, que a criou, e a de A), ou seja, o reforço contou uma só vez.

![(f) Depois da resposta perdida: «Juntada à n.º 2»](capturas/f-replay.png)

#### (h) Um `PATCH` para `resolvida` aparece sem recarregar

Com a janela B visível (não minimizada nem tapada por outras janelas), onde está «✓ Criada — n.º 2» e «Aberta»:

1. Resolver a n.º 2:

   ```bash
   curl -si -X PATCH $U/v1/admin/ocorrencias/2 -H "$J" -H "X-Admin-Token: $T" -d '{"estado":"resolvida"}'
   ```

   No PowerShell:

   ```powershell
   Invoke-RestMethod -Method Patch -Uri http://localhost:3000/v1/admin/ocorrencias/2 -Headers @{ 'X-Admin-Token' = '<ADMIN_TOKEN>' } -ContentType 'application/json' -Body '{"estado":"resolvida"}'
   ```

2. Não recarregar a página. Em até 30 s, ou logo ao clicar na janela, a etiqueta passa de «Aberta» a «Resolvida».

Observado: o `PATCH` deu `200` com `"estado":"resolvida"` e `"versao":5`. Sem recarregar, a etiqueta passou a «Resolvida» 14 s depois.

![(h) Antes do PATCH](capturas/h-antes.png)

![(h) Depois do PATCH, sem recarregar](capturas/h-depois.png)

#### (i) Duas pendentes sem rede; a 1.ª dá `410` e pode ser comunicada como nova

Este cenário mostra também o critério 13 do sprint E2-03: um `410` marca erro e a sincronização continua com a pendente seguinte.

1. Janela A, com rede: comunicar um buraco em 40.5 / -7.7, «Buraco na entrada do parque de estacionamento» → «✓ Criada — n.º 3».
2. Janela B, com rede: comunicar um buraco em 40.50003 / -7.7, «Buraco fundo à entrada do parque». Aparece a candidata n.º 3, a 3 m. Ainda não escolher.
3. Janela B: tirar a rede. Carregar em «É esta» (1.ª pendente, um reforço da n.º 3). Depois, comunicar outro buraco em 40.54 / -7.74, «Buraco na estrada para a aldeia» (2.ª pendente). Ficam as duas «⏳ Por enviar».
4. Resolver a n.º 3:

   ```bash
   curl -si -X PATCH $U/v1/admin/ocorrencias/3 -H "$J" -H "X-Admin-Token: $T" -d '{"estado":"resolvida"}'
   ```

5. Janela B: devolver a rede (se for preciso, carregar em «Sincronizar»). O reforço fica «✕ Erro: A ocorrência foi resolvida e já não aceita reforços.», com o botão «Comunicar como nova ocorrência». A 2.ª pendente é enviada na mesma e fica «✓ Criada — n.º 4».
6. Carregar em «Comunicar como nova ocorrência». Fica «✓ Criada — n.º 5», com a descrição e a localização do reforço.

Observado:

- no passo 1, a comunicação de A ficou «Por enviar (0 tentativas)» com rede, porque o Chrome ainda estava a adiar a etiqueta por causa do reinício do servidor no (f). Com «Sincronizar», ficou «✓ Criada — n.º 3»;
- em B, sem rede, ficaram as duas pendentes com 0 tentativas;
- depois do `PATCH` da n.º 3 (`200`, `"versao":7`) e com a rede de volta, o reforço ficou com o erro e o botão, e a 2.ª pendente ficou «✓ Criada — n.º 4»;
- com «Comunicar como nova ocorrência», ficou «✓ Criada — n.º 5». No servidor, a n.º 5 tem a descrição «Buraco fundo à entrada do parque» e a localização 40.50003 / -7.7.

![(i) Duas pendentes sem rede](capturas/13-duas-pendentes.png)

![(i) A 1.ª com o erro 410 e a 2.ª criada](capturas/13-410-e-criada.png)

![(i) O erro 410 com o botão](capturas/i-410.png)

![(i) Depois de «Comunicar como nova ocorrência»: «Criada — n.º 5»](capturas/i-nova.png)

#### (c) No Firefox, com rede, outro cidadão: «É esta»

O Firefox é outro browser, por isso é outro cidadão. Não tem Background Sync: a página manda a mensagem `{ tipo: 'sincronizar' }` ao service worker (plano B). Com rede, depois do (i):

1. Abrir `http://localhost:3000` no Firefox.
2. Comunicar um buraco em 40.28104 / -7.504, com uma descrição à escolha (pelo menos 10 caracteres).
3. Aparece a candidata «Ocorrência n.º 1 · buraco», «A 4 m · 2 comunicação(ões)», com a fotografia do (a). Carregar em «É esta».
4. Resultado: «✓ Juntada à n.º 1 (3 comunicações)», com «Sem conta».

Observado no sprint E2-03, no Firefox 161: ver o critério 10. O cartão da candidata não mudou nesta versão, por isso a captura `capturas/c-candidata.png` continua válida.

> **Por repetir:** este cenário no Firefox com esta versão (o Firefox não está instalado no computador onde se repetiram os outros). Registar aqui o resultado e substituir `capturas/c-e-esta.png`, porque a lista passou a mostrar «Sem conta».

#### (g) No Firefox, três `503` seguidos: novas tentativas com backoff

1. No terminal do servidor, Ctrl+C e arrancar com a simulação. O servidor responde `503` às 3 primeiras comunicações e depois volta ao normal:

   ```bash
   MONGODB_URI=mongodb://127.0.0.1:27017/reporta-cenarios SIMULAR_503=3 node --env-file=.env servidor.js
   ```

2. No Firefox, abrir a consola (F12 → Consola) e comunicar um buraco em 40.29 / -7.51, «Buraco grande na rotunda do hospital».
3. Resultado: na consola aparecem três linhas `[Plano B] Tentativa falhada (n). Próxima tentativa em … ms.`, com esperas perto de 1 s, 2 s e 4 s (variam entre 70 % e 130 %). A lista mostra «⏳ Por enviar» com 1, 2 e 3 tentativas e, à 4.ª, «✓ Criada — n.º 6».
4. Ctrl+C e arrancar outra vez o servidor sem a simulação.

Observado no sprint E2-03, no Firefox 161: ver o critério 9.

> **Por repetir:** este cenário no Firefox com esta versão. Registar aqui o resultado e substituir `capturas/g-tentativas.png` e `capturas/g-criada.png`, porque a lista passou a mostrar «Sem conta».

#### Tabela de gatilhos

Com a versão a entregar:

| Gatilho                                          | Chrome                                                                                                                       | Firefox                                     | Quem sincroniza | Resultado no servidor                        |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | --------------- | -------------------------------------------- |
| comunicação com rede, sem semelhantes            | evento `sync`                                                                                                                | mensagem ao service worker                  | service worker  | `201` criada                                 |
| comunicação com rede, «É esta»                   | evento `sync`                                                                                                                | mensagem ao service worker                  | service worker  | `201` reforçada                              |
| comunicação sem rede, com semelhante no servidor | o `sync` espera pela rede                                                                                                    | volta a tentar quando há rede (`online`)    | service worker  | `200` reforçada, «Juntada à n.º …»           |
| a rede volta com a aplicação fechada             | o browser dispara o `sync` sozinho                                                                                           | não envia; só quando a aplicação for aberta | service worker  | `201` ou `200`                               |
| `503` ou falha de rede a meio do envio           | o Chrome volta a disparar o `sync` minutos depois; pedir outro com a mesma etiqueta não o antecipa; «Sincronizar» envia logo | a página repete com 1 s, 2 s, 4 s…          | service worker  | nada muda; a pendente fica                   |
| `410` num reforço                                | igual                                                                                                                        | igual                                       | service worker  | nada muda; a pendente fica com erro          |
| sessão expirada com pendentes da conta           | o `sync` termina sem erro e não é repetido                                                                                   | sem backoff                                 | service worker  | `401`; nada muda; a página pede nova entrada |
| nova entrada com o GitHub                        | a página pede o `sync` ao arrancar                                                                                           | mensagem ao service worker ao arrancar      | service worker  | `201` ou `200`, uma vez por pendente         |

A linha do `503` corrige a do sprint anterior. Nos ensaios desta versão vimos que, depois de um `sync` falhado, o Chrome guarda a etiqueta para mais tarde, e o pedido de 30 em 30 s da página (que volta a registar a mesma etiqueta) não o faz correr mais cedo. Só a mensagem direta do botão «Sincronizar» envia logo. Nos cenários (f) e (i) vimos o mesmo depois de reiniciar o servidor: uma comunicação feita com rede ficou «Por enviar (0 tentativas)», e «Sincronizar» enviou-a logo.

### Consolidação · `navigator.storage.persist()`

No arranque, a página chama `navigator.storage.persisted()` e, se der `false`, `navigator.storage.persist()`. O resultado aparece na consola (`[Armazenamento] navigator.storage.persist(): …`) e no rodapé («Armazenamento: persistente» ou «não persistente»).

Sem armazenamento persistente, o browser pode apagar o IndexedDB e a cache da aplicação quando falta espaço. Isso inclui as pendentes que ainda não foram enviadas.

- Chrome: não pergunta nada ao utilizador. Dá `true` ou `false` conforme o uso do site (por exemplo, se a aplicação estiver instalada ou nos marcadores).
- Firefox: pergunta ao utilizador se o site pode guardar dados de forma persistente, e o resultado depende da resposta.

Observado no Chrome 158, em três perfis (o dos ensaios da 4.6 e os dois dos cenários), sem a aplicação instalada: a consola mostrou `[Armazenamento] navigator.storage.persist(): false` e o rodapé «Armazenamento: não persistente (o browser pode apagá-lo se faltar espaço)».

Como ver no Firefox: abrir `http://localhost:3000` num perfil sem dados deste site e responder à pergunta que aparece junto à barra de endereço. O resultado fica no rodapé e na consola (F12 → Consola).

> **Por registar:** o resultado no Firefox (o Firefox não está instalado no computador onde se fizeram os outros ensaios).

### Consolidação · Acessibilidade

- Todos os campos do formulário têm `<label>`. A latitude e a longitude ficam dentro do próprio `<label>`.
- Os estados não dependem só da cor: cada um tem um símbolo e texto («⏳ Por enviar», «✓ Criada — n.º …», «✓ Juntada à n.º …», «✕ Erro: …»), e a identidade aparece escrita («Sem conta», «Conta GitHub»).
- O foco passou a ser bem visível em ligações, botões, campos e mapa (`:focus-visible` com um contorno de 3 px).
- O mapa tinha `aria-label` num `div` sem papel, que os leitores de ecrã ignoram. Ganhou `role="region"`.
- As mensagens de estado usam `role="status"` ou `aria-live`, para serem lidas quando mudam.
- O formulário usa-se só com o teclado (Tab e Enter). No mapa, as setas e as teclas + e − do Leaflet deslocam e aproximam, e a localização também se pode escrever nos campos de latitude e longitude.

**Lighthouse.** Para correr: DevTools → Lighthouse, Mode «Navigation», Device «Mobile», com a categoria «Accessibility» marcada, e «Analyze page load».

Observado no Chrome 158, com o Lighthouse 13.5.0 das DevTools (emula um Moto G Power, com ecrã de 412×823): **Accessibility 100**. A auditoria de acessibilidade não apontou nenhum problema, por isso não houve nada a corrigir. Corremos as quatro categorias que vêm marcadas; as outras deram Performance 84, Best Practices 96 e SEO 91.

![Lighthouse em modo Mobile: Accessibility 100](capturas/lighthouse-mobile.png)

## 4.8 · Reflexão

**Semáforos no mesmo cruzamento.** No nosso caso o raio do `semaforo` é 30 m (ver «Categorias e raios»), mas o problema é o mesmo: num cruzamento, todos os semáforos ficam dentro do raio. No T4, o que separou duas ocorrências no mesmo ponto foi só a categoria.

Há informação que o telemóvel já tem e que não pede trabalho ao cidadão:

- a direção para onde a câmara aponta quando tira a fotografia (bússola, `DeviceOrientationEvent`). Quem fotografa o semáforo avariado da entrada norte e quem fotografa o apagado da entrada oeste apontam em direções diferentes;
- a posição em relação ao cruzamento. Com os semáforos do OpenStreetMap (`highway=traffic_signals`), o servidor podia associar cada comunicação ao semáforo mais próximo na direção para onde a pessoa olha, e juntar por semáforo em vez de por distância.

A regra passava a ser «mesma categoria, até 30 m e direção parecida», por exemplo com menos de 45° de diferença. A fotografia continua a aparecer nas candidatas, por isso, quando a direção não chega, o cidadão ainda pode escolher «É outra».

**O contador `comunicacoes` e a urgência.** O contador não mede a urgência. Mede quantas identidades diferentes comunicaram a ocorrência, e isso depende sobretudo de quantas pessoas passam lá com a aplicação. Distorções:

- trânsito: um buraco pequeno numa avenida junta muitas comunicações, e um buraco perigoso numa rua isolada fica com 1;
- tempo: uma ocorrência aberta há semanas acumula mais do que uma recente e grave;
- identificadores anónimos falsos: o `X-Cidadao` é um UUID escolhido pelo cliente. Nos testes usámos três UUIDs inventados (`A`, `B` e `C`) e o servidor aceitou-os todos. Com um ciclo de `curl` com UUIDs novos, uma pessoa sobe o contador quanto quiser. Apagar os dados do browser também dá um UUID novo;
- o contrário: a mesma pessoa conta duas vezes se comunicar uma vez sem conta e outra com conta (ver a regra das pendentes).

Para mitigar:

- ordenar por uma combinação e não só pelo contador: categoria, idade da ocorrência e comunicações recentes (por exemplo, nos últimos 7 dias);
- comparar o contador com o que é normal naquela zona;
- limitar o número de identificadores novos por endereço IP e por hora;
- dar menos peso a identificadores novos e a comunicações sem fotografia;
- deixar a decisão final a quem faz a triagem.

Com OAuth, criar identidades passa a custar mais. Cada conta conta uma vez em qualquer dispositivo: no cenário (j), o contador subiu uma só vez com a mesma conta em dois browsers. Não resolve tudo, porque criar contas do GitHub é gratuito e a comunicação anónima continua aceite. Mas permite dar mais peso às comunicações com conta e limitar por conta.

**Chaves de idempotência em memória.** Com as chaves só em memória, um reinício apagava-as, mas não apagava o que a primeira tentativa já tinha gravado (a ocorrência ou o reforço). A segunda tentativa chegava com uma chave que o servidor já não conhecia e era tratada como um pedido novo:

- normalmente o contador não subia outra vez. O servidor encontrava a ocorrência com o cidadão já em `cidadaos` e respondia `ja-comunicada`. Mas o cliente recebia uma resposta diferente da primeira (`200 ja-comunicada` em vez de `201 criada`), e a mesma chave com outro corpo já não dava `409`;
- se a ocorrência fosse resolvida entre as duas tentativas, a repetição de uma criação criava uma ocorrência nova, e a de um reforço dava `410`, embora a primeira tentativa tivesse corrido bem.

Com a coleção `ChaveIdempotencia`, a chave fica no MongoDB junto com a resposta, por isso sobrevive a reinícios. No critério 5 do sprint E2-03 e nos T1 a T7 desta versão, depois de reiniciar o servidor, a repetição respondeu `Idempotent-Replayed: true`. O índice TTL apaga cada chave 24 horas depois de criada. O MongoDB verifica de 60 em 60 segundos, por isso pode demorar até mais um minuto.

Se a segunda tentativa chegar depois de a chave expirar, acontece o mesmo que depois de um reinício: o pedido é tratado como novo. Normalmente dá `ja-comunicada` e o contador não sobe; se a ocorrência entretanto foi resolvida, dá os casos acima. Só acontece se o telemóvel ficar mais de 24 horas sem rede logo a seguir a uma resposta perdida. Para reduzir o risco, podia aumentar-se o TTL, à custa de mais espaço na coleção.

**Dados pessoais e RGPD.** O Reporta recolhe:

- fotografias, que podem mostrar caras, matrículas ou o interior de casas. O JPEG original do telemóvel teria metadados EXIF com o GPS e o modelo do telemóvel. A redução no `canvas` gera um JPEG novo, sem esses metadados;
- a localização e a hora de cada comunicação. Juntas com o mesmo identificador, mostram por onde a pessoa anda e a que horas;
- o UUID do `X-Cidadao`. É um pseudónimo, mas continua a ser um dado pessoal, porque liga todas as comunicações do mesmo dispositivo;
- com OAuth, o identificador e o nome da conta do GitHub, que identificam diretamente a pessoa;
- o endereço IP, nos registos do servidor;
- no dispositivo, o IndexedDB guarda as fotografias, as localizações e o histórico, que ficam depois de «Sair».

O RGPD exigiria:

- **Base legal e informação (art. 6.º e 13.º).** O município trata os dados para uma tarefa de interesse público. A aplicação tem de dizer, antes da primeira comunicação, que dados recolhe, para quê, durante quanto tempo e como se exercem os direitos.
- **Minimização (art. 5.º).** Já não guardamos o token do GitHub, não pedimos `scope`, guardamos só o `id` e o nome, e a lista `cidadaos` nunca sai nas respostas (o `toJSON` só devolve os campos do contrato). Falta desfocar caras e matrículas antes de mostrar a fotografia a outros cidadãos (hoje aparece nas candidatas), ou mostrá-la só aos técnicos.
- **Conservação limitada.** As chaves já expiram ao fim de 24 h. Faltaria apagar as fotografias e a lista de cidadãos algum tempo depois de a ocorrência ser resolvida.
- **Direitos dos titulares (art. 15.º a 17.º).** Cada pessoa deve poder ver e apagar as suas comunicações e tirar a sua conta da lista `cidadaos`. No dispositivo, deve haver uma opção para apagar os dados locais, útil num telemóvel partilhado.
- **Segurança (art. 32.º).** HTTPS fora de `localhost`, cookies `Secure` e `HttpOnly` (já temos), acesso restrito à base de dados e uma autenticação de administração melhor do que um token fixo.
- **Avaliação de impacto (art. 35.º)**, por se tratarem localizações e imagens do espaço público em grande escala.
- **Contratos com os subcontratantes**, como o alojamento da base de dados e o GitHub, incluindo as transferências para fora da UE.

## Arranque do zero

É preciso o Git, o Node.js 20.6 ou mais recente (usámos o 24; o `--env-file` e o `fetch` vêm do próprio Node) e uma base de dados MongoDB.

**1. Base de dados MongoDB.** Uma de duas:

- **Local, no Windows:** `winget install --id MongoDB.Server -e`. Fica instalado como serviço do Windows («MongoDB Server (MongoDB)»), que arranca sozinho com o computador e fica à escuta em `127.0.0.1:27017`. Em `MONGODB_URI` fica o valor do `.env.exemplo`, `mongodb://127.0.0.1:27017/reporta`.
- **Alojada, no MongoDB Atlas (gratuito):**
  1. criar um cluster M0;
  2. em Database Access, criar um utilizador com palavra-passe;
  3. em Network Access, autorizar o IP do computador;
  4. em Connect → Drivers, copiar o endereço e acrescentar o nome da base: `MONGODB_URI=mongodb+srv://<utilizador>:<palavra-passe>@<cluster>.mongodb.net/reporta`.

A base e as coleções são criadas pelo servidor na primeira escrita.

**2. Configuração.** No PowerShell, a partir da raiz do repositório:

```powershell
cd servidor
if (-not (Test-Path .env)) { Copy-Item .env.exemplo .env }
```

No `.env`:

- `ADMIN_TOKEN`: um segredo qualquer, usado no `PATCH` de administração;
- `MONGODB_URI`: o do passo 1;
- `SESSAO_SEGREDO`: o valor do comando indicado no próprio `.env.exemplo`;
- `OAUTH_CLIENT_ID` e `OAUTH_CLIENT_SECRET`: só para entrar com o GitHub (ver «4.6 · Fornecedor e configuração»). Sem eles, a aplicação funciona sem conta;
- `SIMULAR_PERDA_RESPOSTA` e `SIMULAR_503` ficam a `0`.

O `.env` não vai para o repositório (está no `.gitignore`).

**3. Instalar e arrancar.**

```powershell
npm.cmd install
node --env-file=.env servidor.js
```

Resultado:

```text
Ligação ao MongoDB estabelecida.
Reporta disponível em http://localhost:3000/
```

A aplicação abre em `http://localhost:3000`.

**4. Confirmar com o T1.** No Git Bash, com o servidor ligado e a base vazia:

```bash
curl -si -X POST http://localhost:3000/v1/ocorrencias -H 'Content-Type: application/json' -H "X-Cidadao: 11111111-1111-4111-8111-111111111111" -H "Idempotency-Key: bbbbbbbb-0000-4000-8000-000000000001" -d '{"categoria":"buraco","descricao":"Buraco fundo na faixa da direita","localizacao":{"lat":40.2810,"lng":-7.5040,"precisao":6}}'
```

Deve responder `201 Created`, com `Location: /v1/ocorrencias/1` e `"resultado":"criada"`.

## Entrega

**Vídeo.** Até 3 minutos, com os cenários (b), (d) e (f). Os passos e os resultados esperados estão em «Consolidação · Cenários (a) a (i) com a versão a entregar». Aqui fica a ordem para caberem em 3 minutos. A ocorrência do (f) é criada antes de gravar, e por isso os números são diferentes dos da consolidação.

Antes de gravar:

1. No Git Bash, na pasta `servidor`, arrancar o servidor com uma base vazia:

   ```bash
   MONGODB_URI=mongodb://127.0.0.1:27017/reporta-video node --env-file=.env servidor.js
   ```

2. Noutro Git Bash, criar as variáveis `U` e `J` da preparação e a ocorrência que vai ser reforçada no (f), de outro cidadão. Fica a n.º 1:

   ```bash
   curl -si -X POST $U/v1/ocorrencias -H "$J" -H "X-Cidadao: 33333333-3333-4333-8333-333333333333" -H "Idempotency-Key: eeeeeeee-0000-4000-8000-000000000001" -d '{"categoria":"buraco","descricao":"Buraco junto a passadeira","localizacao":{"lat":40.2820,"lng":-7.5050,"precisao":5}}'
   ```

3. Abrir as janelas A e B do Chrome lado a lado em `http://localhost:3000`, as duas sem conta e com as DevTools abertas (F12).
4. Copiar o identificador do rodapé da janela A e guardá-lo no Git Bash: `D=<identificador do dispositivo>`.
5. Ter à mão uma imagem para a fotografia.

A gravar: Win+Shift+R abre a gravação de ecrã da Ferramenta de Recorte. Escolher a zona do ecrã e carregar em «Iniciar»; no fim, «Parar» e guardar o MP4.

1. **(b), cerca de 1 minuto.**
   1. Na janela A, tirar a rede (Network → «Offline» e Application → Service workers → «Offline») e recarregar: a aplicação abre sem rede.
   2. Comunicar um buraco em 40.281 / -7.504, com fotografia. Fica «⏳ Por enviar (0 tentativas)».
   3. Ctrl+T e fechar o separador da aplicação.
   4. No Git Bash: `curl -s "$U/v1/ocorrencias/alteracoes?desde=0" -H "X-Cidadao: $D"`. A n.º 2 já está no servidor.
   5. Abrir a aplicação outra vez: «✓ Criada — n.º 2».
2. **(d), cerca de 45 segundos.**
   1. Na janela B, tirar a rede e comunicar um buraco em 40.28102 / -7.50402. Fica «⏳ Por enviar».
   2. Devolver a rede: «✓ Juntada à n.º 2 (2 comunicações)».
3. **(f), cerca de 1 minuto.**
   1. No terminal do servidor, Ctrl+C e `MONGODB_URI=mongodb://127.0.0.1:27017/reporta-video SIMULAR_PERDA_RESPOSTA=1 node --env-file=.env servidor.js`.
   2. Abrir `chrome://inspect/#service-workers`, carregar em «inspect» no `sw.js` de `localhost:3000` e abrir o separador Network.
   3. Na janela A, comunicar um buraco em 40.28201 / -7.505 e carregar em «É esta» na candidata n.º 1.
   4. A 1.ª tentativa do `POST /v1/ocorrencias/1/reforcos` falha sem resposta. Carregar em «Sincronizar» até ficar «✓ Juntada à n.º 1 (2 comunicações)».
   5. No Network, abrir a última tentativa: `201`, a mesma `Idempotency-Key` da 1.ª e `Idempotent-Replayed: true`.

Depois de gravar, carregar o vídeo no YouTube como «Não listado» (ou no Google Drive ou no OneDrive, com partilha por ligação) e pôr a ligação aqui.

> **Por preencher:** a ligação para o vídeo.

**Ensaio num clone limpo.** No PowerShell, numa pasta fora do repositório:

```powershell
git clone --branch entrega-final https://github.com/pedroms21/RuaViva.git reporta-ensaio
cd reporta-ensaio\servidor
Copy-Item .env.exemplo .env
notepad .env          # preencher ADMIN_TOKEN e SESSAO_SEGREDO
npm.cmd install
$env:MONGODB_URI = 'mongodb://127.0.0.1:27017/reporta-ensaio'
node --env-file=.env servidor.js
```

O `MONGODB_URI` definido no terminal ganha ao do `.env`. Assim o T1 corre numa base vazia e dá o id 1. Depois, correr o T1 do passo 4 de «Arranque do zero».

Observado num clone limpo da branch `Sprint-E2-04`: o clone não tem `.env` nem `node_modules`. O `npm install` instalou as três dependências (`express`, `jsonwebtoken` e `mongoose`), e o servidor arrancou com «Ligação ao MongoDB estabelecida.» e «Reporta disponível em http://localhost:3000/». O T1 respondeu `201 Created`, com `Location: /v1/ocorrencias/1` e `"resultado":"criada"`.

**Tag.** No commit a entregar:

```bash
git tag entrega-final
git push origin entrega-final
```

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
cd /c/Prejetos/AI3/RuaViva/servidor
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

Observado: sem rede, GPS com ±8 m, a fotografia ficou com 81 KB e a comunicação apareceu na lista como «⏳ Por enviar». Na captura diz «1 tentativa» porque o Chrome ainda tentou sincronizar e falhou; em modo avião a sério fica a 0.

Nota: as capturas foram tiradas no Chrome com a rede desligada pelas DevTools (página e service worker) e a localização simulada. Para o (c) e o (d) usámos outros perfis do Chrome, para serem cidadãos diferentes.

![Lista com a comunicação «Por enviar»](capturas/a-por-enviar.png)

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
cd /c/Prejetos/AI3/RuaViva/servidor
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

![Candidata antes de «É outra»](capturas/e-candidata.png)

![Ocorrência nova depois de «É outra»](capturas/e-e-outra.png)

### Critério 11 · Sem rede, um problema que já existe termina em «Juntada à n.º …»

Cenário (d): igual ao (c) mas sem rede. Quando sincroniza deve ficar «Juntada à n.º …».

Exemplo: a pendente 4 foi enviada sem rede e o servidor juntou-a à 87, que já estava no telemóvel. O `confirmarPendente` faz numa só transação:

1. apaga a pendente 4;
2. grava em `minhas` `{ idLocal: 4, ocorrenciaId: 87, resultado: 'reforcada' }`;
3. grava a ocorrência 87 com o contador novo.

Tem de ser uma só transação porque o service worker pode ser parado a meio. Se ficasse só a primeira escrita, a comunicação desaparecia da lista. Se ficasse só a segunda, aparecia duas vezes e voltava a ser enviada. Assim ou ficam as três ou nenhuma.

Observado: sem rede ficou «Por enviar». Quando a rede voltou passou a «Juntada à n.º 1 (3 comunicações)». No IndexedDB, `minhas` tem `{ idLocal: 1, ocorrenciaId: 1, resultado: 'reforcada' }`, `pendentes` ficou vazia e `ocorrencias` tem a n.º 1.

![Sem rede, «Por enviar»](capturas/d-por-enviar.png)

![Depois de sincronizar, «Juntada à n.º 1»](capturas/d-juntada.png)

### Critério 12 · Com a resposta perdida, o reforço é repetido com `Idempotent-Replayed: true` e o contador sobe uma vez

Com `curl`, arrancando o servidor com `SIMULAR_PERDA_RESPOSTA=1 SIMULAR_503=2 node --env-file=.env servidor.js` (o que se põe antes do `node` ganha ao `.env`).

Arrancar o servidor (Git Bash; Ctrl+C primeiro se já estiver ligado):

Comando:

```bash
cd /c/Prejetos/AI3/RuaViva/servidor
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

![Reforço depois da resposta perdida](capturas/f-replay.png)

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

![Duas pendentes sem rede](capturas/13-duas-pendentes.png)

Depois fizemos `PATCH` da n.º 1 para `resolvida` e voltámos a ligar a rede. A 1.ª ficou «✕ Erro: A ocorrência foi resolvida e já não aceita reforços.» e a 2.ª foi enviada na mesma: «Criada — n.º 2».

![A 1.ª com erro 410 e a 2.ª criada](capturas/13-410-e-criada.png)

### Critério 14 · Um reforço sem rede de uma ocorrência entretanto resolvida dá `410` e o cidadão pode comunicá-la como nova

Cenário (i): com rede, pedir as candidatas; tirar a rede e escolher «É esta»; resolver essa ocorrência com `PATCH`; voltar a ligar a rede. A pendente fica «Erro: A ocorrência foi resolvida…» e aparece o botão «Comunicar como nova ocorrência».

Como testar: a seguir aos passos do critério 13, na janela B, carregar em «Comunicar como nova ocorrência» na pendente com erro → fica «Criada», com os mesmos dados.

Observado: sem rede ficou «Por enviar» como reforço da n.º 3. Depois do `PATCH` e com a rede de volta ficou «✕ Erro: A ocorrência foi resolvida e já não aceita reforços.» com o botão. Ao carregar no botão ficou «Criada — n.º 4».

![Erro 410 com o botão](capturas/i-410.png)

![Depois de «Comunicar como nova ocorrência»](capturas/i-nova.png)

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

![Antes do PATCH](capturas/h-antes.png)

![Depois do PATCH, sem recarregar](capturas/h-depois.png)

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

## Arranque local

É preciso um servidor MongoDB acessível no endereço de `MONGODB_URI` (por omissão, `mongodb://127.0.0.1:27017/reporta`). No PowerShell, a partir da raiz do repositório:

```powershell
cd servidor
if (-not (Test-Path .env)) { Copy-Item .env.exemplo .env }
npm.cmd install
node --env-file=.env servidor.js
```

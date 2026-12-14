(function (global) {
  async function blobParaDataUrl(blob) {
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binario = '';
    const bloco = 0x8000;
    for (let i = 0; i < bytes.length; i += bloco) {
      binario += String.fromCharCode.apply(null, bytes.subarray(i, i + bloco));
    }
    return `data:${blob.type || 'image/jpeg'};base64,${btoa(binario)}`;
  }

  // Cada pedido segue com a identidade da pendente (ou do pull):
  // - anónima: X-Cidadao com o UUID e credentials: 'omit', para o cookie de
  //   sessão não ir junto (com ele, o servidor usaria a conta);
  // - conta: só o cookie de sessão, sem X-Cidadao.
  function opcoesDeIdentidade(cidadao, cabecalhos = {}) {
    if (global.ReportaBD.eConta(cidadao)) {
      return { headers: cabecalhos, credentials: 'same-origin' };
    }
    return { headers: { ...cabecalhos, 'X-Cidadao': cidadao }, credentials: 'omit' };
  }

  async function enviarPendente(pendente) {
    let url = '/v1/ocorrencias';
    let corpo;

    if (pendente.tipo === 'reforco') {
      url = `/v1/ocorrencias/${pendente.ocorrenciaId}/reforcos`;
      corpo = pendente.comentario ? { comentario: pendente.comentario } : {};
    } else {
      corpo = {
        categoria: pendente.categoria,
        descricao: pendente.descricao,
        localizacao: pendente.localizacao,
      };
      if (pendente.fotografia instanceof Blob) {
        corpo.fotografia = await blobParaDataUrl(pendente.fotografia);
      }
      if (Array.isArray(pendente.recusadas) && pendente.recusadas.length > 0) {
        corpo.recusadas = pendente.recusadas;
      }
    }

    return fetch(url, {
      method: 'POST',
      ...opcoesDeIdentidade(pendente.cidadao, {
        'Content-Type': 'application/json',
        'Idempotency-Key': pendente.chave,
      }),
      body: JSON.stringify(corpo),
    });
  }

  // Pull de uma identidade, com o seu cursor (cursor:<uuid> ou cursor:<conta>).
  // Devolve o número de alterações recebidas, ou null se a resposta for 401.
  async function puxarAlteracoes(bd, cidadao) {
    const cursor = await bd.obterCursor(cidadao);
    const resposta = await fetch(
      `/v1/ocorrencias/alteracoes?desde=${cursor}`,
      opcoesDeIdentidade(cidadao),
    );
    if (resposta.status === 401) return null;
    if (!resposta.ok) throw new Error(`Erro ${resposta.status} ao obter alterações.`);
    const dados = await resposta.json();
    const alteracoes = Array.isArray(dados.alteracoes) ? dados.alteracoes : [];
    await bd.aplicarAlteracoes(cidadao, alteracoes, dados.cursor);
    return alteracoes.length;
  }

  async function executarSincronizacao() {
    const bd = global.ReportaBD;
    const dispositivo = await bd.obterCidadao();
    const sessao = await bd.lerSessao();
    const contaAtual = sessao.autenticado ? sessao.conta : null;
    const fila = (await bd.lerPendentes()).filter((p) => !p.erro);

    let criadas = 0;
    let reforcadas = 0;
    let recusadas = 0;
    let recebidas = 0;
    let sessaoExpirada = false;

    for (const pendente of fila) {
      // Uma pendente da conta só segue com a sessão dessa mesma conta. Sem ela
      // (saiu, expirou ou entrou com outra conta) pára aqui, sem erro e sem
      // apagar nada, até o cidadão entrar de novo.
      if (bd.eConta(pendente.cidadao) && pendente.cidadao !== contaAtual) {
        sessaoExpirada = true;
        break;
      }

      await bd.registarTentativa(pendente.idLocal);

      // Uma falha de rede rejeita o fetch: a exceção pára a sincronização com
      // erro e a pendente fica na fila para a próxima tentativa.
      const resposta = await enviarPendente(pendente);

      if (resposta.status === 201 || resposta.status === 200) {
        const dados = await resposta.json();
        await bd.confirmarPendente(pendente.idLocal, dados.resultado, dados.ocorrencia);
        if (dados.resultado === 'criada') criadas += 1;
        if (dados.resultado === 'reforcada') reforcadas += 1;
        continue;
      }

      if ([400, 404, 409, 410].includes(resposta.status)) {
        let mensagem = `Erro ${resposta.status}`;
        try {
          const erroJson = await resposta.json();
          if (erroJson && erroJson.mensagem) mensagem = erroJson.mensagem;
        } catch (_) {
          // mantém mensagem padrão
        }
        await bd.marcarErro(pendente.idLocal, mensagem, resposta.status);
        recusadas += 1;
        continue;
      }

      // 401: a sessão expirou ou deixou de ser válida. Pára sem erro e sem
      // apagar a pendente, que mantém a sua Idempotency-Key para depois.
      if (resposta.status === 401) {
        sessaoExpirada = true;
        break;
      }

      if (resposta.status >= 500) {
        throw new Error(`Erro ${resposta.status} do servidor.`);
      }

      // Qualquer outra resposta não prevista no contrato (3xx, 403, 413, 429…)
      // também pára com erro: na dúvida, a pendente nunca é apagada.
      throw new Error(`Resposta inesperada ${resposta.status} do servidor.`);
    }

    const porEnviar = (await bd.lerPendentes()).filter((p) => !p.erro).length;

    // Com a fila vazia, o pull do dispositivo e, havendo sessão, o da conta.
    if (!sessaoExpirada && porEnviar === 0) {
      for (const cidadao of contaAtual ? [dispositivo, contaAtual] : [dispositivo]) {
        const recebidasAgora = await puxarAlteracoes(bd, cidadao);
        if (recebidasAgora === null) {
          sessaoExpirada = true;
          break;
        }
        recebidas += recebidasAgora;
      }
    }

    if (sessaoExpirada) {
      return { tipo: 'sessao-expirada', criadas, reforcadas, recusadas, recebidas, porEnviar };
    }

    return {
      tipo: 'sincronizado',
      criadas,
      reforcadas,
      recusadas,
      recebidas,
      porEnviar,
    };
  }

  global.executarSincronizacao = executarSincronizacao;
})(typeof self !== 'undefined' ? self : this);

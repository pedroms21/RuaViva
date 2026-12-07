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

  async function enviarPendente(pendente, cidadao) {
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
      headers: {
        'Content-Type': 'application/json',
        'X-Cidadao': cidadao,
        'Idempotency-Key': pendente.chave,
      },
      body: JSON.stringify(corpo),
    });
  }

  async function executarSincronizacao() {
    const bd = global.ReportaBD;
    const cidadao = await bd.obterCidadao();
    const todasPendentes = await bd.lerPendentesDe(cidadao);
    const fila = todasPendentes.filter((p) => !p.erro);

    let criadas = 0;
    let reforcadas = 0;
    let recusadas = 0;
    let recebidas = 0;
    let pararSemErro = false;

    for (const pendente of fila) {
      await bd.registarTentativa(pendente.idLocal);

      // Uma falha de rede rejeita o fetch: a exceção pára a sincronização com
      // erro e a pendente fica na fila para a próxima tentativa.
      const resposta = await enviarPendente(pendente, cidadao);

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

      if (resposta.status === 401) {
        pararSemErro = true;
        break;
      }

      if (resposta.status >= 500) {
        throw new Error(`Erro ${resposta.status} do servidor.`);
      }

      // Qualquer outra resposta não prevista no contrato (3xx, 403, 413, 429…)
      // também pára com erro: na dúvida, a pendente nunca é apagada.
      throw new Error(`Resposta inesperada ${resposta.status} do servidor.`);
    }

    const restantes = (await bd.lerPendentesDe(cidadao)).filter((p) => !p.erro);
    const porEnviar = restantes.length;

    if (!pararSemErro && porEnviar === 0) {
      const cursor = await bd.obterCursor(cidadao);
      const resPull = await fetch(`/v1/ocorrencias/alteracoes?desde=${cursor}`, {
        headers: { 'X-Cidadao': cidadao },
      });

      if (resPull.status === 401) {
        pararSemErro = true;
      } else if (!resPull.ok) {
        throw new Error(`Erro ${resPull.status} ao obter alterações.`);
      } else {
        const dadosPull = await resPull.json();
        const alteracoes = Array.isArray(dadosPull.alteracoes) ? dadosPull.alteracoes : [];
        await bd.aplicarAlteracoes(cidadao, alteracoes, dadosPull.cursor);
        recebidas = alteracoes.length;
      }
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
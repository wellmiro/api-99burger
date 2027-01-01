require('dotenv').config();
const jwt = require('jsonwebtoken');
const express = require("express");
const cors = require("cors");
const db = require("./config/database");
const axios = require("axios");

const app = express();

const token = require("./token.js"); // Certifique-se que o caminho está correto

// --- MIDDLEWARES ---
app.use(express.json());

// Remove emojis dos textos gravados no banco (colunas utf8 não aceitam 4 bytes:
// "Incorrect string value" quando o nome do contato do WhatsApp tem emoji)
const CAMPOS_SEM_EMOJI = ['nome_cliente', 'endereco_entrega', 'observacao'];
const limparEmojis = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    for (const [chave, valor] of Object.entries(obj)) {
        if (typeof valor === 'string' && CAMPOS_SEM_EMOJI.includes(chave)) {
            obj[chave] = valor.replace(/[\u{10000}-\u{10FFFF}\u200D\uFE0F]/gu, '').trim();
        } else {
            limparEmojis(valor);
        }
    }
};
app.use((req, res, next) => { limparEmojis(req.body); next(); });

// O CORS configurado assim está perfeito para aceitar conexões do seu Portal e App
app.use(cors({
    origin: '*',
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true
}));

// ================================================================
// LOCALIZAÇÃO DA ENTREGA (usada pelo app do motoboy)
// Ordem de confiança:
//   1) "pino"          -> coordenadas gravadas em pedido.rota (cardápio digital)
//   2) "historico"     -> pino de outro pedido do MESMO cliente/endereço
//   3) "endereco"      -> geocodificação do texto, com número da casa, dentro da região da loja
//   4) "aproximado"    -> geocodificação só da rua (sem achar o número) -> o app avisa
//   5) "indisponivel"  -> sem endereço / sem número / não achou -> o app NÃO mostra Maps/Waze
//   (   "pendente"     -> ainda geocodificando; aparece na próxima atualização)
// Nunca se confia em busca solta pelo nome da rua: o resultado precisa cair
// dentro de MOTOBOY_GEOCODE_MAX_KM (padrão 40 km) da loja.
// ================================================================
const GEO_MAX_KM = Number(process.env.MOTOBOY_GEOCODE_MAX_KM) || 40;
const GEO_VIEWBOX_GRAUS = 0.45;            // ~50 km em volta da loja
const GEO_MAX_POR_REQ = 5;                 // máx. de buscas novas por requisição
const GEO_TTL_OK_MS = 1000 * 60 * 60 * 24;
const GEO_TTL_FALHA_MS = 1000 * 60 * 30;
const localizacaoCache = new Map();        // chave = pedido + endereço + rota
let geoFila = Promise.resolve();
let geoUltimaChamada = 0;

function coordsValidas(lat, lng) {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return null;
  if (Math.abs(la) > 90 || Math.abs(ln) > 180) return null;
  if (la === 0 && ln === 0) return null;
  return { lat: la, lng: ln };
}

// Extrai lat/lng de pedido.rota. Aceita:
//   https://www.google.com/maps?q=-23.88,-47.58   (formato gravado pelo checkout)
//   ...?ll=lat,lng | ?destination=lat,lng | .../@lat,lng,17z | .../place/lat,lng
//   '{"lat":-23.5,"lng":-46.6}'  |  "-23.5,-46.6"
function coordsDaRota(rota) {
  if (!rota) return null;
  const str = String(rota).trim();
  const N = "(-?\\d{1,3}(?:\\.\\d+)?)";
  const padroes = [
    new RegExp(`[?&](?:q|query|ll|destination|daddr|center)=${N}(?:%2C|,)\\s*${N}`, "i"),
    new RegExp(`@${N},${N}`),
    new RegExp(`/place/${N},${N}`),
    new RegExp(`^${N}\\s*,\\s*${N}$`),
  ];
  for (const re of padroes) {
    const m = str.match(re);
    if (m) {
      const c = coordsValidas(m[1], m[2]);
      if (c) return c;
    }
  }
  try {
    const parsed = typeof rota === "string" ? JSON.parse(rota) : rota;
    if (parsed && parsed.lat != null && parsed.lng != null) {
      return coordsValidas(parsed.lat, parsed.lng);
    }
  } catch (_) {}
  return null;
}

function semAcento(t) {
  return String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}
function soDigitos(v) { return String(v || "").replace(/\D/g, ""); }

// Só a parte do endereço antes do " | Ref: ..." (a referência não ajuda o mapa)
function enderecoPrincipal(end) { return String(end || "").split("|")[0].trim(); }
function partesEndereco(end) {
  return semAcento(enderecoPrincipal(end)).split(",").map((s) => s.trim()).filter(Boolean);
}

// "123" | "sn" (sem número) | null (não achou número nenhum)
function numeroDoEndereco(end) {
  const partes = partesEndereco(end);
  if (partes.length === 0) return null;
  const reSN = /^(s\s*\/\s*n|s\.?\s*n\.?|sem\s+numero)$/;
  const reNum = /^(?:n(?:o|um)?[.º°]?\s*)?(\d{1,5})[a-z]?$/;
  for (const p of partes.slice(1, 3)) {
    if (reSN.test(p)) return "sn";
    const m = p.match(reNum);
    if (m) return m[1];
  }
  const m1 = partes[0].match(/\s(?:n(?:o|um)?[.º°]?\s*)?(\d{1,5})[a-z]?$/); // "rua x 123"
  if (m1) return m1[1];
  if (/\bs\s*\/\s*n\b/.test(partes[0])) return "sn";
  return null;
}

function ruaNormalizada(end) {
  return (partesEndereco(end)[0] || "")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\b(rua|r|avenida|av|travessa|tv|alameda|estrada|rodovia)\b/g, " ")
    .replace(/\s(?:\d+|s n|sn)$/, "")
    .replace(/\s+/g, " ")
    .trim();
}
function chaveEnderecoCompleto(end) {
  return partesEndereco(end).join(" ").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
}

function locIndisponivel(aviso) { return { tipo: "indisponivel", lat: null, lng: null, aviso: aviso || null }; }

// Procura em pedidos anteriores um pino para o mesmo lugar:
//  - mesmo telefone + mesma rua + mesmo número (ou ambos S/N), ou
//  - endereço completo idêntico (com número) em qualquer cliente da loja.
async function pinDeEnderecoAnterior(p, idEstab) {
  const rua = ruaNormalizada(p.endereco_entrega);
  const num = numeroDoEndereco(p.endereco_entrega);
  if (!rua || rua.length < 3 || num === null) return null;

  const fone = String(p.fone_cliente || "").trim();
  const usaFone = soDigitos(fone).length >= 8;
  const primeiro = enderecoPrincipal(p.endereco_entrega).split(",")[0].trim();
  const like = "%" + primeiro.replace(/[\\%_]/g, "\\$&") + "%";

  const params = [idEstab, p.id_pedido];
  let filtro = "endereco_entrega LIKE ?";
  if (usaFone) { filtro = "(fone_cliente = ? OR endereco_entrega LIKE ?)"; params.push(fone); }
  params.push(like);

  const rows = await executeQuery(
    `SELECT id_pedido, endereco_entrega, rota, fone_cliente
       FROM pedido
      WHERE id_estabelecimento = ? AND id_pedido <> ?
        AND rota IS NOT NULL AND rota <> ''
        AND ${filtro}
      ORDER BY id_pedido DESC
      LIMIT 40`,
    params
  );

  const chave = chaveEnderecoCompleto(p.endereco_entrega);
  const fim9 = soDigitos(fone).slice(-9);
  for (const r of rows) {
    const c = coordsDaRota(r.rota);
    if (!c) continue;
    const mesmoFone = usaFone && soDigitos(r.fone_cliente).slice(-9) === fim9;
    const mesmaRuaNum = ruaNormalizada(r.endereco_entrega) === rua && numeroDoEndereco(r.endereco_entrega) === num;
    const mesmaChave = chaveEnderecoCompleto(r.endereco_entrega) === chave;
    if ((num !== "sn" && mesmaChave) || (mesmoFone && mesmaRuaNum)) return c;
  }
  return null;
}

// Nominatim pede no máx. 1 requisição por segundo
function nominatimNaFila(fn) {
  const run = geoFila.then(async () => {
    const espera = geoUltimaChamada + 1100 - Date.now();
    if (espera > 0) await new Promise((r) => setTimeout(r, espera));
    geoUltimaChamada = Date.now();
    return fn();
  });
  geoFila = run.catch(() => {});
  return run;
}

// Busca o endereço SÓ na região da loja (viewbox + bounded) e confere a distância.
// Retorna { lat, lng, preciso } | null (não achou) | { erroRede: true }
async function geocodificarSeguro(end, loja, numero) {
  const lojaLat = Number(loja && loja.latitude);
  const lojaLng = Number(loja && loja.longitude);
  if (!Number.isFinite(lojaLat) || !Number.isFinite(lojaLng)) return null;

  const principal = enderecoPrincipal(end);
  const orig = principal.split(",").map((s) => s.trim()).filter(Boolean);
  const consultas = [principal];
  if (orig.length > 2) consultas.push(`${orig[0]}, ${orig[1]}`);

  const d = GEO_VIEWBOX_GRAUS;
  const viewbox = `${lojaLng - d},${lojaLat + d},${lojaLng + d},${lojaLat - d}`; // esq,topo,dir,base

  for (const q of consultas) {
    let data;
    try {
      const r = await nominatimNaFila(() =>
        axios.get("https://nominatim.openstreetmap.org/search", {
          params: { q, format: "jsonv2", addressdetails: 1, countrycodes: "br", limit: 5, viewbox, bounded: 1 },
          headers: { "User-Agent": "KaddsBurguer/1.0 (motoboy-rota)" },
          timeout: 7000,
        })
      );
      data = r.data;
    } catch (e) {
      console.warn("[geocode-seguro] falha:", q, e.message);
      return { erroRede: true };
    }
    if (!Array.isArray(data)) continue;
    for (const item of data) {
      const c = coordsValidas(item.lat, item.lon);
      if (!c) continue;
      const km = haversineMetros(lojaLat, lojaLng, c.lat, c.lng) / 1000;
      if (km > GEO_MAX_KM) continue;
      const hn = semAcento(item.address && item.address.house_number).replace(/\D/g, "");
      const preciso = !!hn && numero !== "sn" && hn === String(numero);
      return { lat: c.lat, lng: c.lng, preciso };
    }
  }
  return null;
}

async function resolverLocalizacaoPedido(p, loja, idEstab, podeGeocodificar) {
  const pino = coordsDaRota(p.rota);
  if (pino) return { tipo: "pino", lat: pino.lat, lng: pino.lng, aviso: null };

  // entrega já finalizada sem pino: não vale gastar busca nem mostrar aviso
  if (p.status === "F") return locIndisponivel(null);

  const end = String(p.endereco_entrega || "").trim();
  if (!enderecoPrincipal(end)) {
    return locIndisponivel("Pedido sem endereço de entrega. Confirme com o cliente.");
  }
  const num = numeroDoEndereco(end);
  if (num === null) {
    return locIndisponivel("Endereço sem número: não dá para localizar com segurança. Confirme com o cliente.");
  }

  const chave = `${p.id_pedido}|${end}|${p.rota || ""}`;
  const emCache = localizacaoCache.get(chave);
  if (emCache && Date.now() < emCache.expira) return emCache.loc;
  const guardar = (loc, ttl) => {
    if (localizacaoCache.size > 500) localizacaoCache.clear();
    localizacaoCache.set(chave, { loc, expira: Date.now() + ttl });
    return loc;
  };

  try {
    const hist = await pinDeEnderecoAnterior(p, idEstab);
    if (hist) {
      return guardar({ tipo: "historico", lat: hist.lat, lng: hist.lng, aviso: null }, GEO_TTL_OK_MS);
    }

    if (num === "sn") {
      return guardar(
        locIndisponivel("Endereço sem número (S/N) e sem pino salvo. Confirme o local com o cliente."),
        GEO_TTL_FALHA_MS
      );
    }

    if (!podeGeocodificar()) return { tipo: "pendente", lat: null, lng: null, aviso: null };

    const g = await geocodificarSeguro(end, loja, num);
    if (g && g.erroRede) return { tipo: "pendente", lat: null, lng: null, aviso: null };
    if (!g) {
      return guardar(
        locIndisponivel("Não encontramos esse endereço no mapa. Confirme o local com o cliente."),
        GEO_TTL_FALHA_MS
      );
    }
    if (g.preciso) {
      return guardar({ tipo: "endereco", lat: g.lat, lng: g.lng, aviso: null }, GEO_TTL_OK_MS);
    }
    return guardar(
      { tipo: "aproximado", lat: g.lat, lng: g.lng, aviso: "Local aproximado (só a rua). Confirme o número com o cliente." },
      GEO_TTL_OK_MS
    );
  } catch (e) {
    console.warn("[localizacao] erro no pedido", p.id_pedido, e.message);
    return locIndisponivel("Não foi possível localizar o endereço. Confirme com o cliente.");
  }
}

// Resolve a localização de uma lista de pedidos -> Map(id_pedido -> localizacao)
async function resolverLocalizacoes(pedidos, loja, idEstab) {
  const out = new Map();
  let restantes = GEO_MAX_POR_REQ;
  const podeGeocodificar = () => restantes-- > 0;
  for (const p of pedidos || []) {
    out.set(p.id_pedido, await resolverLocalizacaoPedido(p, loja, idEstab, podeGeocodificar));
  }
  return out;
}
// ================== FIM LOCALIZAÇÃO DA ENTREGA ==================


// --- ROTAS DO MERCADO PAGO ---
const registrarRotasMercadoPago = require("./routes/mercadopago");
// (rotas da loja registradas depois do callback do motoboy, mais abaixo)

// Recalcula o total pago na divisao_pagamento e atualiza pedido.vl_falta
async function recalcularSaldoPedido(id_pedido, id_estabelecimento) {
    const rows = await executeQuery(
        `SELECT 
            p.vl_total,
            p.status,
            p.mp_status,
            COALESCE((SELECT SUM(d.valor_pago) FROM divisao_pagamento d WHERE d.id_pedido = p.id_pedido), 0) AS vl_pago
         FROM pedido p
         WHERE p.id_pedido = ? AND p.id_estabelecimento = ?`,
        [id_pedido, id_estabelecimento]
    );

    if (rows.length === 0) return null;

    const vl_total = Number(rows[0].vl_total) || 0;
    // Pix aprovado no Mercado Pago = pedido 100% pago, mesmo sem linha em divisao_pagamento
    const pago_online = ['approved', 'manual'].includes(rows[0].mp_status) ? 1 : 0;
    const vl_pago = pago_online ? vl_total : (Number(rows[0].vl_pago) || 0);
    const vl_falta = pago_online ? 0 : Math.max(0, Number((vl_total - vl_pago).toFixed(2)));

    await executeQuery(
        "UPDATE pedido SET vl_falta = ? WHERE id_pedido = ? AND id_estabelecimento = ?",
        [vl_falta, id_pedido, id_estabelecimento]
    );

    return { vl_total, vl_pago, vl_falta, status: rows[0].status, pago_online };
}


// --- ROTAS ---

// Keep-alive leve (o checkout chama de tempos em tempos para o servidor não dormir)
app.get("/ping", function (req, res) { res.json({ ok: true, t: Date.now() }); });

app.get("/versao", function (req, res) {
    const ssql = "SELECT plataforma, numero_versao FROM versao";
    db.query(ssql, function (err, result) {
        if (err) return res.status(500).send(err);
        const versoes = {};
        result.forEach(v => versoes[v.plataforma] = v.numero_versao);
        return res.status(200).json(versoes);
    });
});



app.post('/usuarios', token.ValidateJWT, (req, res) => {
    const { nome, email, senha, tipo } = req.body;
    const ssql = "INSERT INTO usuario (nome, email, senha, tipo, status) VALUES (?, ?, ?, ?, 'S')";
    db.query(ssql, [nome, email, senha, tipo || 'A'], (err, result) => {
        if (err) return res.status(500).json({ error: err.message });
        return res.status(201).json({ id_usuario: result.insertId });
    });
});

// Rota para consultar estoque em tempo real
app.get('/produtos/estoque/:id', (req, res) => {
    const idProduto = req.params.id;

    // Correção: Alterado de 'produtos' para 'produto' 
    // e de 'id' para 'id_produto' conforme o seu schema
    const sql = 'SELECT qtd FROM produto WHERE id_produto = ?';

    db.query(sql, [idProduto], (err, results) => {
        if (err) {
            console.error("Erro no SQL de estoque:", err);
            return res.status(500).json({ error: "Erro ao consultar estoque" });
        }

        if (results.length > 0) {
            // Retorna o objeto com a quantidade encontrada
            res.json({ qtd: results[0].qtd });
        } else {
            // Se o produto não existir, retorna 404
            res.status(404).json({ error: "Produto não encontrado" });
        }
    });
});

  // Rotas
  // GET: listar produtos do cardápio com qtd_min e qtd_max
  // O id_estabelecimento vem 'carimbado' no token e o middleware joga no request
app.get("/produtos/cardapio", token.ValidateJWT, function (request, response) {
    
    // SEGURANÇA: Pegamos o ID direto do Token decodificado, nunca do body ou URL
    const id_estabelecimento = request.id_estabelecimento;

    if (!id_estabelecimento) {
        return response.status(400).json({ error: "Estabelecimento não identificado no token." });
    }

    let ssql = `
        SELECT 
            p.id_produto,
            p.nome,
            p.descricao,
            p.url_foto,
            p.preco,
            p.qtd,
            p.qtd_max,
            p.qtd_min,
            p.unidade_medida,
            c.descricao AS categoria,
            c.id_categoria
        FROM produto p
        JOIN produto_categoria c ON c.id_categoria = p.id_categoria
        WHERE p.id_estabelecimento = ? 
        ORDER BY c.ordem
    `;

    // Passamos o ID no array [id_estabelecimento] para evitar SQL Injection
    db.query(ssql, [id_estabelecimento], function (err, result) {
        if (err) {
            console.error("Erro ao buscar produtos:", err);
            return response.status(500).json({ error: "Erro interno no servidor" });
        }

        const produtos = result.map(p => ({
            id_produto: p.id_produto,
            nome: p.nome,
            descricao: p.descricao,
            url_foto: p.url_foto,
            preco: parseFloat(p.preco),
            qtd: Number(p.qtd),
            qtd_max: Number(p.qtd_max),
            qtd_min: Number(p.qtd_min),
            unidade_medida: p.unidade_medida || "UN",
            categoria: p.categoria,
            id_categoria: p.id_categoria
        }));

        return response.status(200).json(produtos);
    });
});


  app.get("/produtos", token.ValidateJWT, function (request, response) {
    const id_estabelecimento = request.id_estabelecimento;

    let ssql = `
        SELECT 
            p.id_produto,
            p.nome,
            p.descricao,
            p.url_foto,
            p.preco,
            p.qtd,
            p.qtd_max,
            p.qtd_min,
            p.unidade_medida,
            c.descricao AS categoria,
            c.id_categoria,
            (
                SELECT COALESCE(SUM(pft.qtd_consumida * i.custo_unitario), 0)
                FROM produto_ficha_tecnica pft
                JOIN insumo i ON i.id_insumo = pft.id_insumo
                WHERE pft.id_produto = p.id_produto
            ) AS custo_total
        FROM produto p
        JOIN produto_categoria c ON c.id_categoria = p.id_categoria
        WHERE p.id_estabelecimento = ?
        ORDER BY c.ordem
    `;

    db.query(ssql, [id_estabelecimento], function (err, result) {
        if (err) {
            console.error("Erro ao buscar produtos:", err);
            return response.status(500).send(err);
        } else {
            const produtos = result.map(p => ({
                id_produto: p.id_produto,
                nome: p.nome,
                descricao: p.descricao,
                url_foto: p.url_foto,
                preco: parseFloat(p.preco),
                qtd: Number(p.qtd),
                qtd_max: Number(p.qtd_max),
                qtd_min: Number(p.qtd_min),
                unidade_medida: p.unidade_medida || "UN",
                categoria: p.categoria,
                id_categoria: p.id_categoria,
                custo_total: parseFloat(p.custo_total) || 0
            }));
            return response.status(200).json(produtos);
        }
    });
});


  // Atualizar produto
 // Atualizar produto - Versão Flexível para Produção
  app.put("/produtos/:id", token.ValidateJWT, function (req, res) {
    const id_produto = req.params.id;
    const id_estabelecimento = req.id_estabelecimento;
    const body = req.body;

    const campos = [];
    const valores = [];

    // Mapeia apenas o que foi enviado no JSON
    const colunasPermitidas = ["nome", "preco", "descricao", "url_foto", "qtd", "qtd_max", "qtd_min", "id_categoria", "unidade_medida"];
    
    Object.keys(body).forEach(chave => {
      if (colunasPermitidas.includes(chave)) {
        campos.push(`${chave} = ?`);
        // Se for preço, garante que não seja negativo
        let valor = body[chave];
        if (chave === 'preco') valor = Math.max(0, parseFloat(valor));
        // Estoque nunca pode ficar negativo
        if (chave === 'qtd') valor = Math.max(0, Number(valor) || 0);
        valores.push(valor);
      }
    });

    if (campos.length === 0) {
      return res.status(400).json({ error: "Nenhum campo válido para atualizar" });
    }

    const ssql = `UPDATE produto SET ${campos.join(", ")} WHERE id_produto = ? AND id_estabelecimento = ?`;
    valores.push(id_produto, id_estabelecimento);

    db.query(ssql, valores, function (err, result) {
      if (err) {
        console.error("Erro ao atualizar produto:", err);
        return res.status(500).json({ error: "Erro interno no banco" });
      }
      if (result.affectedRows === 0) {
        return res.status(403).json({ error: "Produto não encontrado ou acesso negado" });
      }
      return res.status(200).json({ message: "Produto atualizado com sucesso" });
    });
});

// POST - Criar novo produto (Usado pelo Portal React e App Delphi)
app.post("/produtos", token.ValidateJWT, function (req, res) {
    const id_estabelecimento = req.id_estabelecimento; // Vem do Token decodificado
    const { 
        nome, 
        preco, 
        descricao, 
        url_foto, 
        qtd, 
        qtd_max, 
        qtd_min, 
        id_categoria, 
        unidade_medida 
    } = req.body;

    // Validação de campos obrigatórios (conforme seu Delphi envia)
    if (!nome || preco === undefined || !id_categoria) {
        return res.status(400).json({ error: "Campos obrigatórios: nome, preco e id_categoria." });
    }

    // Regra: Se a unidade_medida não vier, vira 'UN'
    const unidadeFinal = unidade_medida || 'UN';

    const ssql = `
        INSERT INTO produto (
            id_categoria, 
            nome, 
            descricao, 
            preco, 
            url_foto, 
            qtd, 
            qtd_max, 
            qtd_min, 
            unidade_medida, 
            id_estabelecimento
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    const valores = [
        id_categoria,
        nome,
        descricao || "",
        Math.max(0, parseFloat(preco)),
        url_foto || "",
        Math.max(0, Number(qtd) || 0),
        qtd_max || 0,
        qtd_min || 0,
        unidadeFinal,
        id_estabelecimento
    ];

    db.query(ssql, valores, function (err, result) {
        if (err) {
            console.error("Erro no INSERT de produto:", err);
            return res.status(500).json({ error: "Erro interno no banco: " + err.message });
        }

        // Retorno 201 (Created) para o Delphi e React
        return res.status(201).json({ 
            id_produto: result.insertId, 
            message: "Produto cadastrado com sucesso!" 
        });
    });
});


  // Deletar um produto pelo id
 // Deletar um produto pelo id (com limpeza de dependências e proteção de histórico)
app.delete("/produtos/:id", token.ValidateJWT, async function (req, res) {
    const id_produto = req.params.id;
    const id_estabelecimento = req.id_estabelecimento;

    if (!id_produto) {
        return res.status(400).json({ error: "ID do produto é obrigatório" });
    }

    try {
        // 1. Confirma se o produto pertence ao estabelecimento logado
        const prod = await executeQuery(
            "SELECT id_produto FROM produto WHERE id_produto = ? AND id_estabelecimento = ?",
            [id_produto, id_estabelecimento]
        );

        if (prod.length === 0) {
            return res.status(403).json({ error: "Produto não encontrado ou acesso negado" });
        }

        // 2. Verifica se o produto já está vinculado a algum pedido histórico
        const vendas = await executeQuery(
            "SELECT COUNT(*) AS total FROM pedido_item WHERE id_produto = ?",
            [id_produto]
        );

        if (vendas[0].total > 0) {
            return res.status(400).json({
                error: "Este produto já possui pedidos registrados e não pode ser excluído."
            });
        }

        // 3. Remove vínculos de ficha técnica e grupos de opções antes de apagar o produto
        await executeQuery("DELETE FROM produto_ficha_tecnica WHERE id_produto = ?", [id_produto]);

        await executeQuery(
            `DELETE i FROM produto_opcao_item i
             INNER JOIN produto_opcao o ON o.id_opcao = i.id_opcao
             WHERE o.id_produto = ?`,
            [id_produto]
        );
        await executeQuery("DELETE FROM produto_opcao WHERE id_produto = ?", [id_produto]);

        // 4. Agora deleta o produto com segurança
        await executeQuery(
            "DELETE FROM produto WHERE id_produto = ? AND id_estabelecimento = ?",
            [id_produto, id_estabelecimento]
        );

        return res.status(200).json({ message: "Produto deletado com sucesso" });
    } catch (err) {
        console.error("Erro ao deletar produto:", err);
        return res.status(500).json({ error: "Erro ao deletar produto: " + err.message });
    }
});



// Rota para buscar grupos e itens do cardápio
app.get("/produtos/cardapio/opcoes/:id_produto", token.ValidateJWT, function (req, res) {
    const id_produto = req.params.id_produto;
    const id_estabelecimento = req.id_estabelecimento; 

    const ssql = `
        SELECT 
            o.id_opcao,
            o.id_produto,
            o.descricao,
            o.ind_obrigatorio,
            o.qtd_max_escolha,
            o.ind_ativo,
            o.ordem AS ordem_grupo,
            i.id_item,
            i.nome_item,
            i.vl_item,
            i.ordem AS ordem_item
        FROM produto p
        INNER JOIN produto_opcao o ON o.id_produto = p.id_produto
        LEFT JOIN produto_opcao_item i ON i.id_opcao = o.id_opcao
        WHERE p.id_produto = ? 
          AND p.id_estabelecimento = ?
          AND o.ind_ativo = 'S'
        ORDER BY o.ordem, i.ordem
    `;

    db.query(ssql, [id_produto, id_estabelecimento], (err, rows) => {
        if (err) {
            return res.status(500).json({ error: err.message });
        }

        // Se rows estiver vazio, ele manda [] e status 200. 
        // O Delphi vai apenas ignorar e não vai estourar Exception.
        res.status(200).json(rows);
    });
});

// Rota para deletar um item específico de um grupo (Adicional)
app.delete("/produtos/opcoes/item/:id_item", token.ValidateJWT, function(req, res) {
    const id_item = req.params.id_item;
    const id_estabelecimento = req.id_estabelecimento; // Vem do Token

    // SQL com "Escalada de Segurança":
    // Só deleta o item se ele estiver ligado a uma opção que pertence ao meu estabelecimento
    const ssql = `
        DELETE i FROM produto_opcao_item i
        INNER JOIN produto_opcao o ON o.id_opcao = i.id_opcao
        INNER JOIN produto p ON p.id_produto = o.id_produto
        WHERE i.id_item = ? AND p.id_estabelecimento = ?
    `;

    db.query(ssql, [id_item, id_estabelecimento], function(error, result) {
        if (error) {
            return res.status(500).json({ error: "Erro ao deletar item", details: error.message });
        }

        // Se affectedRows for 0, o item não existe ou o usuário tentou deletar de outro restaurante
        if (result.affectedRows === 0) {
            return res.status(403).json({ error: "Permissão negada ou item não encontrado." });
        }

        res.status(200).json({ message: "Item removido!", id_item: id_item });
    });
});

  // DELETE - excluir grupo de produto
  app.delete("/produtos/opcoes/:id_opcao", token.ValidateJWT, function (req, res) {
    const id_estabelecimento = req.id_estabelecimento;
    const id_opcao = req.params.id_opcao;

    // DELETE com JOIN para garantir que a opção pertence ao estabelecimento do Token
    const ssql = `
        DELETE o FROM produto_opcao o
        INNER JOIN produto p ON p.id_produto = o.id_produto
        WHERE o.id_opcao = ? AND p.id_estabelecimento = ?
    `;

    db.query(ssql, [id_opcao, id_estabelecimento], (err, result) => {
        if (err) return res.status(500).json({ error: err.message });
        
        if (result.affectedRows === 0) {
            return res.status(403).json({ error: "Não permitido ou não encontrado." });
        }

        res.status(200).json({ message: "Grupo removido com sucesso!" });
    });
});

app.post("/produtos/opcoes", token.ValidateJWT, function (req, res) {
    const { id_produto, descricao, ind_obrigatorio, qtd_max_escolha, ind_ativo, ordem } = req.body;
    const id_estabelecimento = req.id_estabelecimento; // Vem do Token

    // 1. Primeiro valida se o produto é mesmo desse estabelecimento
    db.query("SELECT id_produto FROM produto WHERE id_produto = ? AND id_estabelecimento = ?", 
    [id_produto, id_estabelecimento], (err, result) => {
        if (err || result.length === 0) return res.status(403).json({ error: "Acesso negado" });

        // 2. Insere o grupo
        const sql = `INSERT INTO produto_opcao (id_produto, descricao, ind_obrigatorio, qtd_max_escolha, ind_ativo, ordem) 
                     VALUES (?, ?, ?, ?, ?, ?)`;
        
        db.query(sql, [id_produto, descricao, ind_obrigatorio, qtd_max_escolha, ind_ativo, ordem], (err2, result2) => {
            if (err2) return res.status(500).json({ error: err2.message });
            res.status(201).json({ id_opcao: result2.insertId });
        });
    });
});

// NOVA ROTA NO NODE.JS PARA INSERIR ITENS
app.post("/produtos/opcoes/itens", token.ValidateJWT, function (req, res) {
    // Pegamos os nomes que o Delphi envia no JSON
    const { id_opcao, nome_item, vl_item, descricao_item, ordem } = req.body;

    // Ajustamos o SQL para as colunas REAIS da sua tabela (id_opcao, nome_item, vl_item, descricao, ordem)
    const sql = `INSERT INTO produto_opcao_item (id_opcao, nome_item, vl_item, descricao, ordem) 
                 VALUES (?, ?, ?, ?, ?)`;
    
    // Passamos os valores na ordem correta
    db.query(sql, [id_opcao, nome_item, vl_item, descricao_item || '', ordem || 0], (err, result) => {
        if (err) {
            console.log("Erro no banco:", err.message); // Isso ajuda a debugar no terminal do VS Code
            return res.status(500).json({ error: err.message });
        }
        res.status(201).json({ id_item: result.insertId });
    });
});

// 1. Ver os ingredientes (ficha técnica) de um produto específico
app.get('/produtos/:id_produto/ficha', token.ValidateJWT, (req, res) => {
  const { id_produto } = req.params;
  const id_estabelecimento = req.id_estabelecimento;
  const sql = `
    SELECT T.id_ficha, T.id_insumo, I.nome, I.unidade_medida, T.qtd_consumida, I.custo_unitario, I.qtd_atual
    FROM produto_ficha_tecnica T
    JOIN insumo I ON T.id_insumo = I.id_insumo
    JOIN produto P ON P.id_produto = T.id_produto
    WHERE T.id_produto = ? AND P.id_estabelecimento = ?
  `;
  
  db.query(sql, [id_produto, id_estabelecimento], (err, results) => {
    if (err) {
      console.error("Erro ao buscar ficha técnica:", err);
      return res.status(500).json({ erro: "Erro ao buscar ficha técnica" });
    }
    res.json(results);
  });
});

// 2. Adicionar um insumo na receita de um produto (Ex: X-Salada leva 100g de Frango)
app.post('/produtos/ficha', token.ValidateJWT, async (req, res) => {
    const id_estabelecimento = req.id_estabelecimento;

    const {
        id_produto,
        id_insumo,
        qtd_consumida
    } = req.body;

    if (
        !id_produto ||
        !id_insumo ||
        qtd_consumida == null ||
        isNaN(parseFloat(qtd_consumida)) ||
        parseFloat(qtd_consumida) <= 0
    ) {
        return res.status(400).json({
            erro: "Informe produto, insumo e uma quantidade consumida válida (maior que zero)"
        });
    }

    try {
        const sqlChecagem = `
            SELECT
                (
                    SELECT COUNT(*)
                    FROM produto
                    WHERE id_produto = ?
                      AND id_estabelecimento = ?
                ) AS produto_ok,

                (
                    SELECT COUNT(*)
                    FROM insumo
                    WHERE id_insumo = ?
                      AND id_estabelecimento = ?
                ) AS insumo_ok
        `;

        const check = await executeQuery(sqlChecagem, [
            id_produto,
            id_estabelecimento,
            id_insumo,
            id_estabelecimento
        ]);

        if (
            !check[0].produto_ok ||
            !check[0].insumo_ok
        ) {
            return res.status(403).json({
                erro: "Produto ou insumo não pertence a este estabelecimento"
            });
        }

        const sqlInsert = `
            INSERT INTO produto_ficha_tecnica
                (id_produto, id_insumo, qtd_consumida)
            VALUES (?, ?, ?)
        `;

        const result = await executeQuery(sqlInsert, [
            id_produto,
            id_insumo,
            Number(parseFloat(qtd_consumida).toFixed(3))
        ]);

        const estoqueReal =
            await recalcularEstoqueProduto(
                id_produto,
                id_estabelecimento
            );

        return res.status(201).json({
            sucesso: true,
            id_ficha: result.insertId,
            estoque_calculado: estoqueReal,
            mensagem: "Ingrediente vinculado ao produto com sucesso!"
        });

    } catch (err) {
        console.error(
            "❌ Erro ao adicionar ficha:",
            err
        );

        return res.status(500).json({
            erro: "Erro ao salvar ficha técnica"
        });
    }
});

// 3. Remover um ingrediente da ficha técnica
// Remover um ingrediente da ficha técnica e atualizar estoque principal
app.delete('/produtos/ficha/:id_ficha', token.ValidateJWT, async (req, res) => {
  const { id_ficha } = req.params;
  const id_estabelecimento = req.id_estabelecimento;

  try {
      // 1. Descobrir qual o produto antes de deletar (Segurança)
      const rows = await executeQuery(`
          SELECT T.id_produto FROM produto_ficha_tecnica T 
          JOIN produto P ON P.id_produto = T.id_produto
          WHERE T.id_ficha = ? AND P.id_estabelecimento = ?`, [id_ficha, id_estabelecimento]);

      if (rows.length === 0) return res.status(404).json({ erro: "Item não encontrado ou acesso negado" });

      const id_produto = rows[0].id_produto;

      // 2. Deleta o ingrediente
      await executeQuery(`DELETE FROM produto_ficha_tecnica WHERE id_ficha = ?`, [id_ficha]);

      // 3. Recalcula o estoque do produto principal (Usa a função do fim do arquivo)
      const novoEstoque = await recalcularEstoqueProduto(id_produto, id_estabelecimento);

      res.json({ sucesso: true, id_produto, qtd: novoEstoque, mensagem: "Ingrediente removido e estoque atualizado!" });
  } catch (err) {
      console.error("Erro ao remover item da ficha:", err);
      res.status(500).json({ erro: "Erro ao processar exclusão" });
  }
});

// Endereços já usados pelo cliente, por nome ou telefone (sacola do PDV)
// Precisa ficar ANTES de app.get("/pedidos/:id_pedido").
app.get("/pedidos/enderecos-cliente", token.ValidateJWT, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const idEstab = req.id_estabelecimento;
        const busca = String(req.query.busca || '').trim();
        const digitos = /^[\d\s()+-]+$/.test(busca) ? soDigitos(busca) : '';
        if (digitos ? digitos.length < 8 : busca.length < 3) return res.json({ enderecos_anteriores: [] });

        const filtro = digitos ? 'RIGHT(fone_cliente, 8) = ?' : 'nome_cliente LIKE ?';
        const valor = digitos ? digitos.slice(-8) : `%${busca.replace(/[\\%_]/g, '\\$&')}%`;
        const pedidos = await executeQuery(
            `SELECT nome_cliente, fone_cliente, endereco_entrega, vl_entrega, rota
               FROM pedido
              WHERE id_estabelecimento = ? AND status = 'F' AND ${filtro}
              ORDER BY id_pedido DESC LIMIT 200`,
            [idEstab, valor]);

        const lista = [];
        const vistos = new Set();
        const incluir = (item) => {
            const chave = chaveEnderecoCompleto(item.endereco_completo);
            if (vistos.has(chave) || lista.length >= 8) return;
            vistos.add(chave);
            lista.push(item);
        };
        const nomes = new Map(); // telefone -> nome
        for (const p of pedidos) {
            const fone = endTelefone(p.fone_cliente);
            if (fone.length >= 8 && !nomes.has(fone)) nomes.set(fone, p.nome_cliente);
            const endereco = String(p.endereco_entrega || '').trim();
            if (!endereco || /^retirada/i.test(endereco)) continue;
            incluir({ endereco_completo: endereco, vl_entrega: p.vl_entrega, rota: p.rota || '', nome_cliente: p.nome_cliente, fone });
        }
        if (digitos && !nomes.size) nomes.set(endTelefone(digitos), '');

        // cliente_endereco não tem nome: chega nela pelos telefones encontrados
        if (await enderecosProntos) {
            const est = await executeQuery('SELECT slug FROM estabelecimento WHERE id_estabelecimento = ?', [idEstab]);
            for (const [fone, nome] of [...nomes].slice(0, 5)) {
                if (fone.length < 8 || !est.length) continue;
                for (const e of (await endListarDoCliente(idEstab, fone)).slice(0, END_LIMITE_LISTA)) {
                    const endereco = solEnderecoTexto(e);
                    if (!endereco || vistos.has(chaveEnderecoCompleto(endereco)) || lista.length >= 8) continue;
                    incluir({
                        endereco_completo: endereco,
                        vl_entrega: await solTaxa(est[0].slug, e.latitude, e.longitude),
                        rota: `https://www.google.com/maps?q=${Number(e.latitude)},${Number(e.longitude)}`,
                        nome_cliente: nome, fone
                    });
                }
            }
        }
        return res.json({ enderecos_anteriores: lista });
    } catch (e) {
        console.error('[Endereços PDV] Erro na busca:', e.message);
        return res.status(500).json({ error: 'Não foi possível buscar os endereços.' });
    }
});

app.get("/pedidos/completo/:id_pedido", token.ValidateJWT, async function (request, response) {
    const id_estabelecimento = request.id_estabelecimento;
    const id_pedido = request.params.id_pedido;

    try {
        await recalcularSaldoPedido(id_pedido, id_estabelecimento);

        const sqlPedido = `
            SELECT 
                p.id_pedido,
                DATE_FORMAT(p.dt_pedido, '%d/%m/%Y %H:%i:%s') AS dt_pedido,
                p.status,
                p.nome_cliente,
                p.fone_cliente,
                p.observacao,
                p.forma_pagamento,
                p.numero_mesa,
                p.numero_pessoas,
                p.vl_subtotal,
                p.vl_entrega,
                p.dinheiro,
                p.troco,
                p.local_consumo,
                p.session_id,
                (SELECT u.nome FROM motorista m JOIN usuario u ON u.id_usuario = m.id_usuario WHERE m.id_motorista = p.id_motorista LIMIT 1) AS nome_motorista,
                p.endereco_entrega,
                u.nome AS nome_login,
                p.rota,
                p.vl_total,
                CASE WHEN p.mp_status = 'pending' AND p.mp_payment_id IS NULL AND p.status <> 'W' THEN NULL ELSE p.mp_status END AS mp_status,
                CASE WHEN p.mp_status IN ('approved','manual') THEN 1 ELSE 0 END AS pago_online,
                CASE
                    WHEN p.mp_status IN ('approved','manual') THEN p.vl_total
                    ELSE COALESCE((SELECT SUM(d.valor_pago) FROM divisao_pagamento d WHERE d.id_pedido = p.id_pedido), 0)
                END AS vl_pago,
                CASE
                    WHEN p.mp_status IN ('approved','manual') THEN 0
                    ELSE COALESCE(p.vl_falta, p.vl_total)
                END AS vl_falta
            FROM pedido p
            LEFT JOIN usuario u ON u.id_usuario = p.id_usuario
            WHERE p.id_pedido = ? AND p.id_estabelecimento = ?
        `;

        const sqlItens = `
            SELECT 
                p.id_pedido,
                p.numero_mesa,
                p.nome_cliente,
                p.numero_pessoas,
                i.id_item,
                o.nome AS nome_produto,
                o.url_foto,
                i.qtd,
                i.vl_unitario,
                i.vl_total,
                i.observacao
            FROM pedido_item i
            JOIN pedido p ON i.id_pedido = p.id_pedido
            JOIN produto o ON o.id_produto = i.id_produto
            WHERE i.id_pedido = ? AND p.id_estabelecimento = ?
        `;

        const sqlPagamentos = `
            SELECT 
                d.id_divisao,
                d.id_pedido,
                d.id_usuario,
                COALESCE(u.nome, '') AS nome_usuario,
                d.valor_pago,
                d.forma_pagamento,
                COALESCE(d.observacao, '') AS observacao,
                DATE_FORMAT(d.dt_pagamento, '%d/%m/%Y %H:%i:%s') AS dt_pagamento
            FROM divisao_pagamento d
            LEFT JOIN usuario u ON u.id_usuario = d.id_usuario
            WHERE d.id_pedido = ?
            ORDER BY d.id_divisao ASC
        `;

        const resPedido = await executeQuery(sqlPedido, [id_pedido, id_estabelecimento]);
        if (resPedido.length === 0) {
            return response.status(404).json({ error: "Pedido não encontrado" });
        }

        const [resItens, resPagamentos] = await Promise.all([
            executeQuery(sqlItens, [id_pedido, id_estabelecimento]),
            executeQuery(sqlPagamentos, [id_pedido])
        ]);

        return response.status(200).json({
            pedido: resPedido[0],
            itens: resItens,
            pagamentos: resPagamentos
        });
    } catch (err) {
        console.error("Erro em /pedidos/completo:", err);
        return response.status(500).json({ error: err.message });
    }
});

// 1. Listar todos os insumos do estabelecimento logado
app.get('/insumos', token.ValidateJWT, (req, res) => {
  const id_estabelecimento = req.id_estabelecimento;
  const sql = "SELECT * FROM insumo WHERE id_estabelecimento = ? ORDER BY nome ASC";
  
  db.query(sql, [id_estabelecimento], (err, results) => {
    if (err) {
      console.error("Erro ao buscar insumos:", err);
      return res.status(500).json({ erro: "Erro ao buscar insumos" });
    }
    res.json(results);
  });
});

// 2. Cadastrar um novo insumo (ex: Farinha de Trigo, Kg, etc.)
app.post('/insumos', token.ValidateJWT, (req, res) => {
  const id_estabelecimento = req.id_estabelecimento;
  const { nome, unidade_medida, qtd_atual, qtd_minima, custo_unitario } = req.body;

  if (!nome) {
    return res.status(400).json({ erro: "O nome do insumo é obrigatório" });
  }

  const UNIDADES_VALIDAS = ["UN", "KG", "G", "L", "ML"];
  const unidadeSegura = UNIDADES_VALIDAS.includes(unidade_medida) ? unidade_medida : "UN";
  
  const sql = `
    INSERT INTO insumo (id_estabelecimento, nome, unidade_medida, qtd_atual, qtd_minima, custo_unitario) 
    VALUES (?, ?, ?, ?, ?, ?)
  `;
  
  db.query(sql, [id_estabelecimento, nome, unidadeSegura, Math.max(0, Number(qtd_atual) || 0), qtd_minima || 0, custo_unitario || 0], (err, result) => {
    if (err) {
      console.error("Erro ao cadastrar insumo:", err);
      return res.status(500).json({ erro: "Erro ao cadastrar insumo" });
    }
    res.json({ sucesso: true, id_insumo: result.insertId, mensagem: "Insumo cadastrado com sucesso!" });
  });
});



// ===================================================================================
// EDIÇÃO DE ITENS EM PEDIDO ABERTO (PDV)
// ===================================================================================
function erroHttp(status, mensagem) {
    const e = new Error(mensagem);
    e.httpStatus = status;
    return e;
}

// null = pode editar; senão devolve o motivo do bloqueio
function motivoBloqueioEdicao(p) {
    const status = String(p.status || '').toUpperCase();
    const mp = String(p.mp_status || '').toLowerCase();
    if (status === 'F') return 'Pedido já finalizado: não é possível alterar os itens.';
    if (status === 'C') return 'Pedido cancelado: não é possível alterar os itens.';
    if (mp === 'approved' || mp === 'manual') return 'Pedido já pago no Pix: não é possível alterar os itens.';
    // QR/copia e cola já enviado com valor fixo: mudar os itens deixaria o valor do Pix errado
    if (status === 'W' || (mp === 'pending' && p.mp_payment_id)) {
        return 'Há um Pix aguardando pagamento com o valor atual: não é possível alterar os itens.';
    }
    return null;
}

// Executa a alteração com o pedido travado (FOR UPDATE): ninguém finaliza/paga no meio
async function comPedidoTravado(idPedido, idEstab, fn) {
    const { conn, liberar } = await obterConexaoTransacao();
    try {
        await queryConn(conn, 'START TRANSACTION');
        const rows = await queryConn(
            conn,
            `SELECT id_pedido, status, mp_status, mp_payment_id, session_id, vl_entrega, vl_total,
                    vl_comissao, dinheiro, local_consumo
               FROM pedido WHERE id_pedido = ? AND id_estabelecimento = ? FOR UPDATE`,
            [idPedido, idEstab]
        );
        if (!rows.length) throw erroHttp(404, 'Pedido não localizado.');
        const resultado = await fn(conn, rows[0]);
        await queryConn(conn, 'COMMIT');
        return resultado;
    } catch (err) {
        try { await queryConn(conn, 'ROLLBACK'); } catch (e) { /* ignora */ }
        throw err;
    } finally {
        liberar();
    }
}

// vl_subtotal / vl_total / troco / comissão a partir dos itens gravados
async function recalcularTotaisPedidoConn(conn, pedido) {
    const soma = await queryConn(conn, 'SELECT COALESCE(SUM(vl_total), 0) AS subtotal FROM pedido_item WHERE id_pedido = ?', [pedido.id_pedido]);
    const subtotal = deCentavos(emCentavos(soma[0].subtotal));
    const total = deCentavos(emCentavos(subtotal) + emCentavos(pedido.vl_entrega));
    const dinheiro = Number(pedido.dinheiro) || 0;
    const troco = dinheiro > 0 ? Math.max(0, deCentavos(emCentavos(dinheiro) - emCentavos(total))) : 0;

    await queryConn(conn, 'UPDATE pedido SET vl_subtotal = ?, vl_total = ?, troco = ? WHERE id_pedido = ?',
        [subtotal, total, troco, pedido.id_pedido]);
    await sincronizarComissaoPedido(pedido.id_pedido, conn);

    // Débito em aberto (ainda não abatido em nenhum Pix) acompanha o novo valor
    if (emCentavos(total) !== emCentavos(pedido.vl_total)) {
        const comissao = calcularTaxaPlataforma(total);
        await queryConn(
            conn,
            `UPDATE repasse_lancamento
                SET vl_comissao_aberto = ?, vl_comissao = ?
              WHERE id_pedido = ? AND status = 'ABERTO'
                AND vl_comissao_aberto = vl_comissao AND vl_motoboy_aberto = vl_taxa_motoboy`,
            [comissao, comissao, pedido.id_pedido]
        );
    }
    return { subtotal, total };
}

function responderErroEdicao(res, err, contexto) {
    if (err.httpStatus) return res.status(err.httpStatus).json({ error: err.message });
    console.error(contexto, err);
    return res.status(500).json({ message: 'Erro interno', error: err.message });
}

app.put("/pedidos/atualizar_valor_total/:id_pedido", token.ValidateJWT, async function (request, response) {
    const idPedido = parseInt(request.params.id_pedido, 10);
    const id_estabelecimento = request.id_estabelecimento;

    try {
        await comPedidoTravado(idPedido, id_estabelecimento, async (conn, pedido) => {
            // Pedido finalizado / cancelado / pago: o valor fica congelado
            if (motivoBloqueioEdicao(pedido)) return;
            await recalcularTotaisPedidoConn(conn, pedido);
        });

        const saldo = await recalcularSaldoPedido(idPedido, id_estabelecimento);

        return response.status(200).json({
            message: "Valor total atualizado com sucesso",
            id_pedido: idPedido,
            ...saldo
        });
    } catch (err) {
        return responderErroEdicao(response, err, "Erro ao atualizar valor total:");
    }
});

// Endpoint para validar a existência do pedido antes de processar a notificação
app.get("/pedido/check/:id_pedido", token.ValidateJWT, function (req, res) {
    const id_pedido = req.params.id_pedido;
    const id_estabelecimento = req.id_estabelecimento;

    // Busca apenas o ID para confirmar que ele existe e pertence ao estabelecimento
    const ssql = "SELECT id_pedido FROM pedido WHERE id_pedido = ? AND id_estabelecimento = ?";

    db.query(ssql, [id_pedido, id_estabelecimento], function (err, result) {
        if (err) return res.status(500).json({ error: err.message });

        if (result.length > 0) {
            return res.status(200).json({ status: "existe" });
        } else {
            return res.status(404).json({ status: "nao_encontrado" });
        }
    });
});

// Versão (hash) dos pedidos: o app consulta antes de baixar a lista completa.
// Usa o mesmo filtro de data e de visibilidade do GET /pedidos: se mudar lá, mude aqui.
// Precisa ficar ANTES de app.get("/pedidos/:id_pedido").
app.get("/pedidos/versao", token.ValidateJWT, function (request, response) {
    const id_est = request.id_estabelecimento;
    const data = request.query.data || waBrasiliaTexto().slice(0, 10);

    if (typeof data !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data)) {
        return response.status(400).json({ error: "Data inválida. Use YYYY-MM-DD." });
    }

    const ssql = `
        SELECT
            p.id_pedido,
            p.status,
            p.vl_total,
            p.id_motorista,
            CASE WHEN p.mp_status = 'pending' AND p.mp_payment_id IS NULL AND p.status <> 'W' THEN NULL ELSE p.mp_status END AS mp_status,
            COALESCE(p.comprovante_enviado, 0) AS comprovante_enviado
        FROM pedido p
        WHERE p.id_estabelecimento = ?
          AND (p.status <> 'W' OR p.mp_status = 'pending')
          AND NOT (p.mp_payment_id IS NOT NULL AND COALESCE(p.mp_status, '') NOT IN ('approved','pending','manual','cancelled','refunded'))
          AND DATE(p.dt_pedido) >= ?
        ORDER BY p.id_pedido
    `;

    db.query(ssql, [id_est, data], function (err, result) {
        if (err) {
            console.error("Erro ao calcular versão dos pedidos:", err);
            return response.status(500).json({ error: "Erro interno no servidor." });
        }
        const versao = require('crypto').createHash('sha1').update(JSON.stringify(result)).digest('hex');
        return response.status(200).json({ versao });
    });
});

 app.get("/pedidos", token.ValidateJWT, function (request, response) {
    const id_est = request.id_estabelecimento;
    const { data } = request.query;

    let params = [id_est];
    let filtro_data = "";

    if (data) {
        filtro_data = " AND DATE(p.dt_pedido) >= ? ";
        params.push(data);
    }

    const ssql = `
        SELECT 
            p.id_pedido,
            p.status,
            DATE_FORMAT(p.dt_pedido, '%d/%m/%Y %H:%i:%s') AS dt_pedido,
            p.vl_subtotal,
            p.vl_entrega,
            p.forma_pagamento,
            CASE WHEN p.mp_status = 'pending' AND p.mp_payment_id IS NULL AND p.status <> 'W' THEN NULL ELSE p.mp_status END AS mp_status,
            COALESCE(p.comprovante_enviado, 0) AS comprovante_enviado,
            p.vl_total,
            CASE 
                WHEN p.mp_status IN ('approved','manual') THEN p.vl_total
                ELSE COALESCE((SELECT SUM(d.valor_pago) FROM divisao_pagamento d WHERE d.id_pedido = p.id_pedido), 0)
            END AS vl_pago,
            CASE 
                WHEN p.mp_status IN ('approved','manual') THEN 0
                ELSE COALESCE(
                    p.vl_falta,
                    GREATEST(0, p.vl_total - COALESCE((SELECT SUM(d.valor_pago) FROM divisao_pagamento d WHERE d.id_pedido = p.id_pedido), 0))
                )
            END AS vl_falta,
            p.numero_mesa,
            p.numero_pessoas,
            p.local_consumo,
            p.session_id,
            (SELECT u.nome FROM motorista m JOIN usuario u ON u.id_usuario = m.id_usuario WHERE m.id_motorista = p.id_motorista LIMIT 1) AS nome_motorista,
            COUNT(i.id_item) AS qtd_item,
            p.nome_cliente,
            p.fone_cliente
        FROM pedido p
        LEFT JOIN pedido_item i ON i.id_pedido = p.id_pedido
        WHERE p.id_estabelecimento = ?
          AND (p.status <> 'W' OR p.mp_status = 'pending')
          AND NOT (p.mp_payment_id IS NOT NULL AND COALESCE(p.mp_status, '') NOT IN ('approved','pending','manual','cancelled','refunded'))
          ${filtro_data}
        GROUP BY 
            p.id_pedido, p.status, p.forma_pagamento, p.mp_status, p.dt_pedido,
            p.vl_subtotal, p.vl_entrega, p.vl_total, p.vl_falta,
            p.nome_cliente, p.numero_mesa, p.numero_pessoas, p.local_consumo,
            p.session_id, p.id_motorista, p.comprovante_enviado, p.mp_payment_id, p.fone_cliente
        ORDER BY p.id_pedido DESC
    `;

    db.query(ssql, params, function (err, result) {
        if (err) {
            console.error("Erro ao listar pedidos:", err);
            return response.status(500).json({ error: "Erro interno no servidor." });
        }
        return response.status(200).json(result);
    });
});



  // 1. ADICIONADO: token.ValidateJWT para segurança
app.get("/pedidos/itens", token.ValidateJWT, function (request, response) {
      
      // 2. ADICIONADO: Pegar o ID da empresa que vem do Token decodificado
      const id_estabelecimento = request.id_estabelecimento;

      let ssql = `
          SELECT 
              p.id_pedido,
              DATE_FORMAT(p.dt_pedido, '%d/%m/%Y %H:%i:%s') AS dt_pedido,
              p.status,
              p.nome_cliente,
              p.forma_pagamento,
              p.vl_entrega,
              p.endereco_entrega,
              p.rota,
              u.nome AS nome_login,
              i.id_item,
              o.nome AS nome_produto,
              o.url_foto,
              i.vl_unitario,
              i.qtd,
              i.vl_total AS vl_total_item,
              i.observacao AS obs_item,
              p.vl_total,
              c.descricao AS categoria,
              c.url_icone AS categoria_icone
          FROM pedido p
          LEFT JOIN usuario u ON u.id_usuario = p.id_usuario
          JOIN pedido_item i ON i.id_pedido = p.id_pedido
          JOIN produto o ON o.id_produto = i.id_produto
          LEFT JOIN produto_categoria c ON c.id_categoria = o.id_categoria
          WHERE p.id_estabelecimento = ? AND p.status <> 'W'
          ORDER BY p.dt_pedido
      `;

      // 3. ALTERADO: Passando o parâmetro id_estabelecimento para a query
      db.query(ssql, [id_estabelecimento], function (err, result) {
          if (err) {
              return response.status(500).send(err);
          } else {
              // Agrupa em uma única passada (Map), sem travar o servidor
              const mapa = new Map();

              result.forEach((ped) => {
                  let pedido = mapa.get(ped.id_pedido);
                  if (!pedido) {
                      pedido = {
                          id_pedido: ped.id_pedido,
                          dt_pedido: ped.dt_pedido,
                          status: ped.status,
                          nome_cliente: ped.nome_cliente,
                          forma_pagamento: ped.forma_pagamento,
                          vl_entrega: ped.vl_entrega ?? null,
                          endereco_entrega: ped.endereco_entrega ?? null,
                          rota: ped.rota ?? null,
                          nome_login: ped.nome_login,
                          vl_total: ped.vl_total,
                          itens: []
                      };
                      mapa.set(ped.id_pedido, pedido);
                  }
                  pedido.itens.push({
                      id_item: ped.id_item,
                      nome_produto: ped.nome_produto,
                      url_foto: ped.url_foto,
                      qtd: ped.qtd,
                      vl_unitario: ped.vl_unitario,
                      vl_total: ped.vl_total_item,
                      observacao: ped.obs_item ?? null,
                      categoria: ped.categoria ?? 'Sem Categoria',
                      categoria_icone: ped.categoria_icone ?? null
                  });
              });

              const pedidos = Array.from(mapa.values());

              return response.status(200).json(pedidos);
          }
      });
});


 app.get("/pedidos/resumo", token.ValidateJWT, function (request, response) {
      const id_estabelecimento = request.id_estabelecimento;

      let ssql = `
          SELECT 
              p.id_pedido,
              DATE_FORMAT(p.dt_pedido, '%d/%m/%Y %H:%i:%s') AS dt_pedido,
              p.status,
              p.nome_cliente,
              p.observacao,
              p.forma_pagamento,
              p.vl_entrega,
              p.dinheiro,
              p.troco,
              p.local_consumo,
              p.endereco_entrega,
              u.nome AS nome_login,
              p.rota,
              p.vl_total
          FROM pedido p
          LEFT JOIN usuario u ON u.id_usuario = p.id_usuario
          WHERE p.id_estabelecimento = ? AND p.status <> 'W'
          ORDER BY p.dt_pedido
      `;

      db.query(ssql, [id_estabelecimento], function (err, result) {
          if (err) {
              return response.status(500).send(err);
          } else {
              return response.status(200).json(result);
          }
      });
});

app.get('/pedidos/historico/:slug/:session_id', (req, res) => {
    const { slug, session_id } = req.params;

    const ssql = `
        SELECT 
            p.id_pedido,
            p.nome_cliente,
            p.status,
            DATE_FORMAT(p.dt_pedido, '%d/%m/%Y %H:%i') AS dt_pedido,
            p.vl_total,
            p.forma_pagamento,
            CASE
                WHEN p.status = 'W' THEN 1
                WHEN p.status = 'A' AND EXISTS (
                    SELECT 1 FROM notificacoes n
                     WHERE n.id_pedido = p.id_pedido
                       AND n.tipo = 'CARDAPIO_DIGITAL'
                       AND n.status = 'A'
                ) THEN 1
                ELSE 0
            END AS pode_cancelar
        FROM pedido p
        JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
        WHERE e.slug = ? AND p.session_id = ?
        ORDER BY p.id_pedido DESC
    `;

    db.query(ssql, [slug, session_id], (err, result) => {
        if (err) return res.status(500).json(err);
        res.json(result);
    });
});


// ---------------------------------------------------------------------------------------
// Cancelamento do Pix PENDENTE (tela do QR Code) — NUNCA prende o cliente na tela.
// Devolve: 'cancelled' (MP confirmou) | 'approved' (já foi pago) | 'nao_confirmado' (MP lento/fora do ar).
// ---------------------------------------------------------------------------------------
const MP_TIMEOUT_CANCELAR_MS = 8000;

function logErroMP(contexto, id_pedido, e) {
    console.error(
        `❌ [MP] ${contexto} (pedido ${id_pedido}) | http=${e.response?.status || 'sem resposta'} | code=${e.code || '-'} | body=`,
        e.response?.data ? JSON.stringify(e.response.data) : e.message
    );
}

async function cancelarPixPendenteNoMP(pedido, id_pedido) {
    const tokenMP = pedido.mp_access_token || process.env.MP_ACCESS_TOKEN;
    const url = `https://api.mercadopago.com/v1/payments/${encodeURIComponent(pedido.mp_payment_id)}`;
    const opts = { headers: { Authorization: `Bearer ${tokenMP}` }, timeout: MP_TIMEOUT_CANCELAR_MS };

    const consultar = async (contexto) => {
        try {
            return (await axios.get(url, opts)).data.status;
        } catch (e) {
            logErroMP(contexto, id_pedido, e);
            return null;
        }
    };

    const statusMP = await consultar('consulta do pagamento');
    if (statusMP === 'approved') return 'approved';
    if (['cancelled', 'rejected', 'refunded', 'charged_back'].includes(statusMP)) return 'cancelled';

    // pending / in_process / desconhecido (consulta falhou): tenta cancelar a cobrança
    try {
        const r = await axios.put(url, { status: 'cancelled' }, opts);
        if (r.data?.status === 'cancelled') {
            console.log(`🚫 Cobrança Pix do pedido ${id_pedido} cancelada no Mercado Pago.`);
            return 'cancelled';
        }
    } catch (e) {
        logErroMP('cancelamento do pagamento', id_pedido, e);
    }

    // Falhou: confere uma última vez (pode ter sido pago no meio do caminho)
    const statusFinal = await consultar('reconsulta após falha no cancelamento');
    if (statusFinal === 'approved') return 'approved';
    if (['cancelled', 'rejected'].includes(statusFinal)) return 'cancelled';
    return 'nao_confirmado';
}

const MENSAGEM_PIX_JA_PAGO = 'Seu pagamento já foi aprovado! Redirecionando para o acompanhamento do pedido.';

// Cancelamento pelo CLIENTE (histórico / tela do QR Code).
// Regra: só cancela enquanto o atendente NÃO aceitou no Delphi, ou seja, enquanto a notificação
// do pedido ainda está com status 'A' (o Delphi muda para 'L' ao aceitar/recusar).
// Pedido Pix aguardando pagamento ('W') ainda não tem notificação e pode ser cancelado.
app.post('/pedidos/cancelar-cliente', async (req, res) => {
    const { id_pedido, slug, session_id } = req.body || {};
    if (!id_pedido || !slug || !session_id) {
        return res.status(400).json({ error: 'Dados insuficientes para cancelar o pedido.' });
    }

    // ---- 1) Pré-checagem SEM transação/lock (busca por id_pedido + session_id + slug) ----
    try {
        const pre = await executeQuery(
            `SELECT p.id_pedido, p.id_estabelecimento, p.status, p.forma_pagamento, p.vl_total,
                    p.mp_payment_id, p.mp_status, e.mp_access_token
               FROM pedido p
               INNER JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
              WHERE p.id_pedido = ? AND p.session_id = ? AND e.slug = ?
              LIMIT 1`,
            [id_pedido, session_id, slug]
        );
        if (pre.length === 0) {
            return res.status(404).json({ error: 'Pedido não encontrado.' });
        }
        const ped = pre[0];

        // Idempotência: já cancelado/estornado => OK
        if (ped.status === 'C' || ['cancelled', 'refunded'].includes(ped.mp_status)) {
            if (ped.status !== 'C' && ped.status === 'W') {
                await executeQuery(`UPDATE pedido SET status = 'C' WHERE id_pedido = ? AND status = 'W'`, [id_pedido]);
            }
            return res.status(200).json({ ok: true, sucesso: true, ja_cancelado: true });
        }

        // ---- 2) Pix aguardando pagamento ('W'): cancela sem segurar o cliente ----
        if (ped.status === 'W') {
            const resultado = ped.mp_payment_id
                ? await cancelarPixPendenteNoMP(ped, id_pedido)
                : 'cancelled'; // sem cobrança no MP: só cancela o pedido

            if (resultado === 'approved') {
                // Pagou no meio do caminho: o pedido segue o fluxo normal (W -> A) e o front redireciona
                confirmarPixEGerarNotificacao(String(ped.mp_payment_id))
                    .catch(e => console.error(`[PIX] Falha ao confirmar pedido ${id_pedido} após tentativa de cancelamento:`, e.message));
                return res.status(409).json({
                    codigo: 'PEDIDO_JA_ACEITO',
                    mensagem: MENSAGEM_PIX_JA_PAGO,
                    error: MENSAGEM_PIX_JA_PAGO
                });
            }

            // Atualização atômica: só cancela se ainda estiver 'W' (o webhook pode ter promovido para 'A')
            const upd = await executeQuery(
                `UPDATE pedido SET status = 'C', mp_status = 'cancelled' WHERE id_pedido = ? AND status = 'W'`,
                [id_pedido]
            );
            if (!upd.affectedRows) {
                const atual = await executeQuery('SELECT status FROM pedido WHERE id_pedido = ?', [id_pedido]);
                if (atual[0]?.status === 'C') return res.status(200).json({ ok: true, sucesso: true, ja_cancelado: true });
                return res.status(409).json({
                    codigo: 'PEDIDO_JA_ACEITO',
                    mensagem: MENSAGEM_PIX_JA_PAGO,
                    error: MENSAGEM_PIX_JA_PAGO
                });
            }

            if (resultado === 'cancelled') {
                try {
                    if (ped.mp_payment_id) await liberarCompensacoes({ mpPaymentId: String(ped.mp_payment_id) });
                    await cancelarDebitoRepasse(id_pedido);
                } catch (ledgerErr) {
                    console.error(`[Ledger] Erro ao reverter repasse (cancelamento Pix pendente, pedido ${id_pedido}):`, ledgerErr.message);
                }
            } else {
                // MP lento/fora do ar: cliente é liberado, e tentamos cancelar a cobrança de novo em segundo plano
                console.warn(`⚠️ Pedido ${id_pedido} cancelado no banco, mas o MP não confirmou o cancelamento. Nova tentativa em 30s.`);
                setTimeout(() => {
                    cancelarPixPendenteNoMP(ped, id_pedido)
                        .then(r => console.log(`[MP] Retentativa de cancelamento do pedido ${id_pedido}: ${r}`))
                        .catch(e => logErroMP('retentativa de cancelamento', id_pedido, e));
                }, 30000);
            }

            return res.status(200).json({ ok: true, sucesso: true, mp_confirmado: resultado === 'cancelled' });
        }
    } catch (preErr) {
        console.error('Erro na pré-checagem de /pedidos/cancelar-cliente:', preErr);
        return res.status(500).json({ error: 'Erro ao cancelar o pedido. Tente novamente.' });
    }

    // ---- 3) Demais casos (pedido já aberto 'A' ou além): fluxo com trava + estorno ----
    let obtida;
    try {
        obtida = await obterConexaoTransacao();
    } catch (e) {
        return res.status(500).json({ error: 'Não foi possível cancelar agora. Tente novamente.' });
    }
    const { conn, liberar } = obtida;

    try {
        await queryConn(conn, 'START TRANSACTION');

        // Trava o pedido: o aceite do Delphi e o cancelamento do cliente entram em fila aqui
        const peds = await queryConn(
            conn,
            `SELECT id_pedido, id_estabelecimento, status, forma_pagamento, vl_total, mp_payment_id
               FROM pedido
              WHERE id_pedido = ? AND session_id = ?
              FOR UPDATE`,
            [id_pedido, session_id]
        );
        if (peds.length === 0) {
            await queryConn(conn, 'ROLLBACK');
            return res.status(404).json({ error: 'Pedido não encontrado.' });
        }
        const pedido = peds[0];

        const estab = await queryConn(
            conn,
            'SELECT slug, mp_access_token FROM estabelecimento WHERE id_estabelecimento = ?',
            [pedido.id_estabelecimento]
        );
        if (estab.length === 0 || estab[0].slug !== slug) {
            await queryConn(conn, 'ROLLBACK');
            return res.status(404).json({ error: 'Pedido não encontrado.' });
        }
        pedido.mp_access_token = estab[0].mp_access_token;

        if (pedido.status === 'C') {
            await queryConn(conn, 'COMMIT');
            return res.status(200).json({ ok: true, sucesso: true, ja_cancelado: true });
        }

        if (pedido.status === 'A') {
            const notifs = await queryConn(
                conn,
                `SELECT id_notificacao, status FROM notificacoes
                  WHERE id_pedido = ? AND tipo = 'CARDAPIO_DIGITAL'
                  ORDER BY id_notificacao DESC LIMIT 1
                  FOR UPDATE`,
                [id_pedido]
            );
            if (notifs.length === 0 || notifs[0].status !== 'A') {
                await queryConn(conn, 'ROLLBACK');
                return res.status(409).json({
                    codigo: 'PEDIDO_JA_ACEITO',
                    error: 'O estabelecimento já aceitou o seu pedido, então não é mais possível cancelar por aqui.'
                });
            }
        } else if (pedido.status !== 'W') {
            await queryConn(conn, 'ROLLBACK');
            return res.status(409).json({
                codigo: 'PEDIDO_JA_ACEITO',
                error: 'O estabelecimento já aceitou o seu pedido, então não é mais possível cancelar por aqui.'
            });
        }

        // Pix pago => estorna; Pix pendente => cancela a cobrança. Se falhar, lança erro (nada é cancelado).
        const mpStatusNovo = await estornarPixDoPedido(pedido, id_pedido);

        await queryConn(
            conn,
            `UPDATE notificacoes SET status = 'C'
              WHERE id_pedido = ? AND tipo = 'CARDAPIO_DIGITAL' AND status = 'A'`,
            [id_pedido]
        );

        if (mpStatusNovo) {
            await queryConn(conn, `UPDATE pedido SET status = 'C', mp_status = ? WHERE id_pedido = ?`, [mpStatusNovo, id_pedido]);
        } else {
            await queryConn(conn, `UPDATE pedido SET status = 'C' WHERE id_pedido = ?`, [id_pedido]);
        }

        await queryConn(conn, 'COMMIT');

        try {
            if (pedido.mp_payment_id && mpStatusNovo) {
                await liberarCompensacoes({ mpPaymentId: String(pedido.mp_payment_id) });
            }
            await cancelarDebitoRepasse(id_pedido);
        } catch (ledgerErr) {
            console.error(`[Ledger] Erro ao reverter repasse (cancelamento do cliente, pedido ${id_pedido}):`, ledgerErr.message);
        }

        return res.status(200).json({ ok: true, sucesso: true, reembolsado: mpStatusNovo === 'refunded' });
    } catch (err) {
        try { await queryConn(conn, 'ROLLBACK'); } catch (e) { /* ignora */ }
        if (err.codigoHttp) {
            return res.status(err.codigoHttp).json({ error: err.message });
        }
        console.error('Erro em /pedidos/cancelar-cliente:', err);
        return res.status(500).json({ error: 'Erro ao cancelar o pedido. Tente novamente.' });
    } finally {
        liberar();
    }
});

// Saldo devedor (dinheiro/cartão) ainda não compensado da loja logada
app.get('/repasse/saldo', token.ValidateJWT, async (req, res) => {
    try {
        const r = await executeQuery(
            `SELECT COALESCE(SUM(vl_motoboy_aberto), 0)  AS motoboy_a_compensar,
                    COALESCE(SUM(vl_comissao_aberto), 0) AS comissao_a_compensar,
                    COUNT(*) AS pedidos_em_aberto
               FROM repasse_lancamento
              WHERE id_estabelecimento = ? AND status = 'ABERTO'`,
            [req.id_estabelecimento]
        );
        const x = r[0] || {};
        return res.json({
            motoboy_a_compensar: Number(x.motoboy_a_compensar || 0),
            comissao_a_compensar: Number(x.comissao_a_compensar || 0),
            total: Number(x.motoboy_a_compensar || 0) + Number(x.comissao_a_compensar || 0),
            pedidos_em_aberto: Number(x.pedidos_em_aberto || 0)
        });
    } catch (e) {
        console.error('Erro em /repasse/saldo:', e.message);
        return res.status(500).json({ error: 'Erro ao consultar o saldo de repasse.' });
    }
});

app.get('/pedidos/acompanhar/:id_pedido', (req, res) => {
    const idPedido = req.params.id_pedido;

    const ssql = `
        SELECT 
            p.id_pedido, p.nome_cliente, p.status,
            p.vl_subtotal, p.vl_entrega, p.vl_total,
            p.endereco_entrega, p.forma_pagamento,
            DATE_FORMAT(p.dt_pedido, '%d/%m/%Y %H:%i') AS dt_pedido
        FROM pedido p
        WHERE p.id_pedido = ?
    `;

    db.query(ssql, [idPedido], (err, result) => {
        if (err || result.length === 0) return res.status(404).json({ error: 'Pedido não encontrado' });

        const pedido = result[0];

        const ssqlItens = `
            SELECT i.qtd, pr.nome AS nome_produto, i.vl_total
            FROM pedido_item i
            JOIN produto pr ON pr.id_produto = i.id_produto
            WHERE i.id_pedido = ?
        `;

        db.query(ssqlItens, [idPedido], (err2, itens) => {
            res.status(200).json({ ...pedido, itens });
        });
    });
});

  app.put('/usuarios/:id', token.ValidateJWT, (req, res) => {
    const { nome, email, tipo, senha, status, latitude, longitude } = req.body;
    const { id } = req.params;
    const id_estabelecimento = req.id_estabelecimento;

    // 🛵 Se for o Motoboy atualizando localização/status (sem nome nem email):
    if (latitude !== undefined || longitude !== undefined || (status && !nome)) {
        const sqlGps = `
            UPDATE usuario 
            SET latitude = COALESCE(?, latitude), 
                longitude = COALESCE(?, longitude) 
            WHERE id_usuario = ?
        `;
        db.query(sqlGps, [latitude || null, longitude || null, id], (err) => {
            if (err) {
                console.error("Erro ao atualizar GPS do motoboy:", err);
                return res.status(500).json({ error: err.message });
            }
            return res.status(200).json({ message: "Status e localização atualizados com sucesso!" });
        });
        return; // Encerra aqui sem pedir nome, email ou tipo!
    }

    // 🖥️ Se for a edição de perfil do painel desktop (onde nome e email são obrigatórios):
    if (!nome || !email || !tipo) {
        return res.status(400).json({ error: 'Nome, E-mail e Tipo são obrigatórios!' });
    }

    let sql;
    let params;

    if (senha && senha.trim() !== '') {
        sql = `UPDATE usuario SET nome=?, email=?, senha=?, tipo=? 
               WHERE id_usuario = ? AND id_estabelecimento = ?`;
        params = [nome, email, tipo, senha, id, id_estabelecimento];
    } else {
        sql = `UPDATE usuario SET nome=?, email=?, tipo=? 
               WHERE id_usuario = ? AND id_estabelecimento = ?`;
        params = [nome, email, tipo, id, id_estabelecimento];
    }

    db.query(sql, params, (err, result) => {
        if (err) return res.status(500).json({ error: 'Erro no banco: ' + err.message });
        res.status(200).json({ message: 'Perfil atualizado com sucesso!' });
    });
});


 app.get("/pedidos/itens_lista", token.ValidateJWT, function (request, response) {
    let ssql = `
        SELECT 
            p.id_pedido,
            p.numero_mesa,
            p.nome_cliente,
            p.numero_pessoas,
            i.id_item,
            o.nome AS nome_produto,
            o.url_foto,
            i.qtd,
            i.vl_unitario,
            i.vl_total,
            i.observacao
        FROM pedido p
        JOIN pedido_item i ON i.id_pedido = p.id_pedido
        JOIN produto o ON o.id_produto = i.id_produto
        WHERE p.status <> 'W'
        ORDER BY p.dt_pedido, i.id_item
    `;

    db.query(ssql, (err, results) => {
        if (err) {
            return response.status(500).json({ error: err.message });
        }
        const itens = results.map(r => ({
            ...r,
            qtd: parseInt(r.qtd, 10) || 0,
            vl_unitario: parseFloat(r.vl_unitario) || 0,
            vl_total: parseFloat(r.vl_total) || 0
        }));
        response.json(itens);
    });
});


  // GET /categorias - Listar categorias do estabelecimento logado
app.get('/categorias', token.ValidateJWT, (req, response) => {
    // Pegamos o ID direto do Token decodificado (injetado pelo seu middleware)
    const id_estabelecimento = req.id_estabelecimento;

    if (!id_estabelecimento) {
        return response.status(400).json({ error: "Estabelecimento não identificado no token." });
    }

    let ssql = "SELECT id_categoria, descricao, ordem, url_icone ";
    ssql += "FROM produto_categoria ";
    ssql += "WHERE id_estabelecimento = ? "; 
    ssql += "ORDER BY ordem";

    db.query(ssql, [id_estabelecimento], function (err, result) {
        if (err) {
            console.error("Erro ao buscar categorias:", err);
            return response.status(500).json({ error: "Erro interno no servidor" });
        }
        return response.status(200).json(result);
    });
});

// POST /categorias - Cadastrar nova categoria
app.post('/categorias', token.ValidateJWT, (req, res) => {
    const id_estabelecimento = req.id_estabelecimento;
    const { descricao, ordem, url_icone } = req.body;

    if (!descricao || ordem == null || !url_icone) {
        return res.status(400).json({ error: 'Campos obrigatórios faltando: descricao, ordem, url_icone' });
    }

    const ssql = 'INSERT INTO produto_categoria (descricao, ordem, url_icone, id_estabelecimento) VALUES (?, ?, ?, ?)';
    
    db.query(ssql, [descricao, ordem, url_icone, id_estabelecimento], (err, result) => {
        if (err) {
            console.error("Erro ao cadastrar categoria:", err);
            return res.status(500).json({ error: "Erro ao cadastrar categoria" });
        }
        return res.status(201).json({
            id_categoria: result.insertId,
            message: 'Categoria cadastrada com sucesso'
        });
    });
});

// PUT /categorias/:id - Atualizar categoria com trava de segurança
app.put('/categorias/:id', token.ValidateJWT, (req, res) => {
    const id_categoria = req.params.id;
    const id_estabelecimento = req.id_estabelecimento;
    const { descricao, ordem, url_icone } = req.body;

    if (!descricao || ordem == null || !url_icone) {
        return res.status(400).json({ error: 'Campos obrigatórios faltando' });
    }

    const ssql = `
        UPDATE produto_categoria 
        SET descricao = ?, ordem = ?, url_icone = ? 
        WHERE id_categoria = ? AND id_estabelecimento = ?
    `;

    db.query(ssql, [descricao, ordem, url_icone, id_categoria, id_estabelecimento], (err, result) => {
        if (err) {
            console.error("Erro ao atualizar categoria:", err);
            return res.status(500).json({ error: "Erro ao atualizar categoria" });
        }
        
        if (result.affectedRows === 0) {
            return res.status(403).json({ error: "Categoria não encontrada ou acesso negado" });
        }

        return res.status(200).json({ message: 'Categoria atualizada com sucesso' });
    });
});

// DELETE /categorias/:id - Apagar categoria com trava de segurança
app.delete('/categorias/:id', token.ValidateJWT, (req, res) => {
    const id_categoria = req.params.id;
    const id_estabelecimento = req.id_estabelecimento;

    const ssql = 'DELETE FROM produto_categoria WHERE id_categoria = ? AND id_estabelecimento = ?';
    
    db.query(ssql, [id_categoria, id_estabelecimento], (err, result) => {
        if (err) {
            console.error("Erro ao deletar categoria:", err);
            return res.status(500).json({ error: "Erro ao deletar categoria" });
        }

        if (result.affectedRows === 0) {
            return res.status(403).json({ error: "Categoria não encontrada ou acesso negado" });
        }

        return res.status(200).json({ message: 'Categoria deletada com sucesso' });
    });
});



    app.delete("/pedidos/:id_pedido", token.ValidateJWT, async function (request, response) {
    const idPedido = request.params.id_pedido;
    const id_estabelecimento = request.id_estabelecimento;

    try {
        const check = await executeQuery(
            "SELECT status, id_repasse_motoboy FROM pedido WHERE id_pedido = ? AND id_estabelecimento = ? LIMIT 1",
            [idPedido, id_estabelecimento]
        );
        if (!check.length) {
            return response.status(404).json({ error: "Pedido não encontrado." });
        }
        if (check[0].status === 'F' || check[0].id_repasse_motoboy != null) {
            return response.status(409).json({ error: "Pedido já finalizado ou vinculado a repasse não pode ser excluído." });
        }

        try {
            await cancelarDebitoRepasse(idPedido, id_estabelecimento);
        } catch (ledgerErr) {
            console.error(`[Ledger] Erro ao cancelar repasse do pedido excluído ${idPedido}:`, ledgerErr.message);
        }
        await executeQuery("DELETE FROM notificacoes WHERE id_pedido = ? AND id_estabelecimento = ?", [idPedido, id_estabelecimento]);
        await executeQuery("DELETE FROM pedido_avaliacao WHERE id_pedido = ? AND id_estabelecimento = ?", [idPedido, id_estabelecimento]);
        await executeQuery("UPDATE promo_brinde SET id_pedido = NULL, usado_em = NULL WHERE id_pedido = ? AND id_estabelecimento = ?", [idPedido, id_estabelecimento]);
        await executeQuery("DELETE FROM divisao_pagamento WHERE id_pedido = ?", [idPedido]);
        await executeQuery("DELETE FROM pedido_item WHERE id_pedido = ?", [idPedido]);
        await executeQuery("DELETE FROM pedido WHERE id_pedido = ? AND id_estabelecimento = ?", [idPedido, id_estabelecimento]);

        return response.status(200).json({
            message: "Pedido deletado com sucesso",
            id_pedido: idPedido
        });
    } catch (err) {
        return response.status(500).json({ error: err.message });
    }
});


  app.put("/pedidos/numero_pessoas/:id_pedido", token.ValidateJWT, function (request, response) {

      // URL exemplo:
      // http://localhost:3000/pedidos/numero_pessoas/1000
      // no body: { "numero_pessoas": 3 }

      const numeroPessoas = request.body.numero_pessoas;
      const idPedido = request.params.id_pedido;

      if (typeof numeroPessoas !== 'number' || numeroPessoas < 1) {
          return response.status(400).json({ error: "Número de pessoas inválido." });
      }

      let ssql = "UPDATE pedido SET numero_pessoas = ? WHERE id_pedido = ?";

      db.query(ssql, [numeroPessoas, idPedido], function (err, result) {
          if (err) {
              return response.status(500).send(err);
          } else {
              return response.status(200).json({ id_pedido: idPedido, numero_pessoas: numeroPessoas });
          }
      });

  });

  app.put("/pedidos/forma_pagamento/:id_pedido", token.ValidateJWT, function (request, response) {

    // URL exemplo:
    // http://localhost:3000/pedidos/forma_pagamento/1000
    // no body: { "forma_pagamento": "Dinheiro" }

    const formaPagamento = request.body.forma_pagamento;
    const idPedido = request.params.id_pedido;

    if (typeof formaPagamento !== 'string' || formaPagamento.trim() === '') {
        return response.status(400).json({ error: "Forma de pagamento inválida." });
    }

    let ssql = "UPDATE pedido SET forma_pagamento = ? WHERE id_pedido = ?";

    db.query(ssql, [formaPagamento, idPedido], function (err, result) {
        if (err) {
            return response.status(500).send(err);
        } else {
            return response.status(200).json({ id_pedido: idPedido, forma_pagamento: formaPagamento });
        }
    });

});


  app.put("/pedidos/endereco/:id_pedido", token.ValidateJWT, function (request, response) {

      const enderecoEntrega = request.body.endereco_entrega;
      const rota = request.body.rota || null; // pode vir vazio ou null
      const idPedido = parseInt(request.params.id_pedido, 10);

      if (!enderecoEntrega || enderecoEntrega.trim() === "") {
          return response.status(400).json({ error: "Endereço de entrega inválido." });
      }

      let ssql = "UPDATE pedido SET endereco_entrega = ?, rota = ? WHERE id_pedido = ?";

      db.query(ssql, [enderecoEntrega, rota, idPedido], function (err, result) {
          if (err) {
              return response.status(500).send(err);
          } else if (result.affectedRows === 0) {
              return response.status(404).json({ 
                  error: "Pedido não encontrado." 
              });
          } else {
              if (rota) waEnviarRastreioAposConfirmar(idPedido);
              return response.status(200).json({ 
                  id_pedido: idPedido, 
                  endereco_entrega: enderecoEntrega,
                  rota: rota
              });
          }
      });

  });


  app.delete("/pedidos/itens/:id_item", token.ValidateJWT, async function (request, response) {
      const idItem = parseInt(request.params.id_item, 10);
      const idEstab = request.id_estabelecimento;
      if (!idItem) return response.status(400).json({ error: 'Item inválido.' });

      try {
          const achado = await executeQuery(
              `SELECT i.id_pedido FROM pedido_item i
                 INNER JOIN pedido p ON p.id_pedido = i.id_pedido
                WHERE i.id_item = ? AND p.id_estabelecimento = ?`,
              [idItem, idEstab]
          );
          if (!achado.length) return response.status(404).json({ error: 'Item não encontrado.' });
          const idPedido = achado[0].id_pedido;

          const totais = await comPedidoTravado(idPedido, idEstab, async (conn, pedido) => {
              const bloqueio = motivoBloqueioEdicao(pedido);
              if (bloqueio) throw erroHttp(409, bloqueio);

              const itens = await queryConn(conn, 'SELECT id_item, vl_total FROM pedido_item WHERE id_pedido = ?', [idPedido]);
              if (itens.length <= 1) {
                  throw erroHttp(409, 'Este é o único item do pedido. Para retirar tudo, cancele o pedido.');
              }

              const restante = itens.filter(i => i.id_item !== idItem)
                  .reduce((acc, i) => acc + emCentavos(i.vl_total), 0) + emCentavos(pedido.vl_entrega);
              const pagos = await queryConn(conn, 'SELECT COALESCE(SUM(valor_pago), 0) AS pago FROM divisao_pagamento WHERE id_pedido = ?', [idPedido]);
              if (emCentavos(pagos[0].pago) > restante) {
                  throw erroHttp(409, 'O valor já recebido ficaria maior que o total do pedido. Estorne um pagamento antes de excluir o item.');
              }

              await queryConn(conn, 'DELETE FROM pedido_item WHERE id_item = ? AND id_pedido = ?', [idItem, idPedido]);
              return recalcularTotaisPedidoConn(conn, pedido);
          });

          const saldo = await recalcularSaldoPedido(idPedido, idEstab);
          return response.status(200).json({
              id_item: idItem,
              id_pedido: idPedido,
              vl_total: totais.total,
              vl_falta: saldo ? saldo.vl_falta : totais.total
          });
      } catch (err) {
          return responderErroEdicao(response, err, 'Erro ao excluir item:');
      }
  });

  // Altera só a observação de um item já lançado (ex.: "sem milho"), sem apagar e relançar o pedido
  app.put("/pedidos/itens/:id_item/observacao", token.ValidateJWT, async function (request, response) {
      const idItem = parseInt(request.params.id_item, 10);
      const idEstab = request.id_estabelecimento;
      const obs = String((request.body && request.body.observacao) || '').replace(/\s+/g, ' ').trim();
      if (!idItem) return response.status(400).json({ error: 'Item inválido.' });
      if (obs.length > 200) return response.status(400).json({ error: 'Observação muito longa (máximo 200 caracteres).' });

      try {
          const achado = await executeQuery(
              `SELECT i.id_pedido FROM pedido_item i
                 INNER JOIN pedido p ON p.id_pedido = i.id_pedido
                WHERE i.id_item = ? AND p.id_estabelecimento = ?`,
              [idItem, idEstab]
          );
          if (!achado.length) return response.status(404).json({ error: 'Item não encontrado.' });
          const idPedido = achado[0].id_pedido;

          await comPedidoTravado(idPedido, idEstab, async (conn, pedido) => {
              const bloqueio = motivoBloqueioEdicao(pedido);
              if (bloqueio) throw erroHttp(409, bloqueio);

              const atual = await queryConn(conn, 'SELECT observacao FROM pedido_item WHERE id_item = ? AND id_pedido = ?', [idItem, idPedido]);
              if (!atual.length) throw erroHttp(404, 'Item não encontrado.');
              // brinde e oferta têm o texto usado para identificar o item na comanda
              if (/^\s*(OFERTA|BRINDE)/i.test(String(atual[0].observacao || ''))) {
                  throw erroHttp(409, 'Item de brinde/oferta não pode ter a observação alterada.');
              }
              await queryConn(conn, 'UPDATE pedido_item SET observacao = ? WHERE id_item = ? AND id_pedido = ?',
                  [obs || null, idItem, idPedido]);
          });

          return response.status(200).json({ id_item: idItem, id_pedido: idPedido, observacao: obs });
      } catch (err) {
          return responderErroEdicao(response, err, 'Erro ao alterar observação do item:');
      }
  });

  // 1) GET: Lista totais + pagamentos parciais já lançados na mesa/pedido
app.get("/pedidos/:id_pedido/pagamentos", token.ValidateJWT, async (req, res) => {
    const { id_pedido } = req.params;
    const id_estabelecimento = req.id_estabelecimento;

    try {
        const resumo = await recalcularSaldoPedido(id_pedido, id_estabelecimento);
        if (!resumo) {
            return res.status(404).json({ error: "Pedido não encontrado." });
        }

        const pagamentos = await executeQuery(
            `SELECT 
                d.id_divisao,
                d.id_pedido,
                d.id_usuario,
                COALESCE(u.nome, '') AS nome_usuario,
                d.valor_pago,
                d.forma_pagamento,
                COALESCE(d.observacao, '') AS observacao,
                DATE_FORMAT(d.dt_pagamento, '%d/%m/%Y %H:%i:%s') AS dt_pagamento
             FROM divisao_pagamento d
             LEFT JOIN usuario u ON u.id_usuario = d.id_usuario
             WHERE d.id_pedido = ?
             ORDER BY d.id_divisao ASC`,
            [id_pedido]
        );

        return res.status(200).json({
            id_pedido: Number(id_pedido),
            vl_total: resumo.vl_total,
            vl_pago: resumo.vl_pago,
            vl_falta: resumo.vl_falta,
            status: resumo.status,
            pagamentos: pagamentos.map(p => ({
                ...p,
                valor_pago: Number(p.valor_pago) || 0
            }))
        });
    } catch (err) {
        console.error("Erro ao buscar pagamentos do pedido:", err);
        return res.status(500).json({ error: err.message });
    }
});

// 2) POST: Lança 1 pagamento parcial OU vários de uma vez ({ pagamentos: [...] })
app.post("/pedidos/:id_pedido/pagamentos", token.ValidateJWT, async (req, res) => {
    const { id_pedido } = req.params;
    const id_estabelecimento = req.id_estabelecimento;
    const { valor_pago, forma_pagamento, observacao, id_usuario, pagamentos } = req.body;

    // Aceita tanto um array { pagamentos: [...] } quanto um pagamento único { valor_pago, forma_pagamento, observacao }
    const lista = Array.isArray(pagamentos) && pagamentos.length > 0
        ? pagamentos
        : [{ valor_pago, forma_pagamento, observacao, id_usuario }];

    for (const item of lista) {
        if (!Number(item.valor_pago) || Number(item.valor_pago) <= 0) {
            return res.status(400).json({ error: "Todos os pagamentos precisam ter valor_pago maior que zero." });
        }
        if (!item.forma_pagamento || String(item.forma_pagamento).trim() === "") {
            return res.status(400).json({ error: "Todos os pagamentos precisam ter forma_pagamento." });
        }
    }

    const totalLancado = lista.reduce((acc, item) => acc + Number(item.valor_pago), 0);

    try {
        const saldoAtual = await recalcularSaldoPedido(id_pedido, id_estabelecimento);
        if (!saldoAtual) {
            return res.status(404).json({ error: "Pedido não encontrado." });
        }
        if (saldoAtual.status === 'C') {
            return res.status(400).json({ error: "Pedido cancelado não pode receber pagamento." });
        }
        if (totalLancado > saldoAtual.vl_falta + 0.01) {
            return res.status(400).json({
                error: `Total informado (R$ ${totalLancado.toFixed(2)}) é maior que o saldo restante (Falta: R$ ${saldoAtual.vl_falta.toFixed(2)}).`
            });
        }

        const agora = new Date();
        agora.setHours(agora.getHours() - 3);
        const dtPagamento = agora.toISOString().slice(0, 19).replace('T', ' ');

        const valoresInsert = lista.map(item => [
            id_pedido,
            item.id_usuario || req.id_usuario || null,
            Number(Number(item.valor_pago).toFixed(2)),
            String(item.forma_pagamento).trim(),
            item.observacao ? String(item.observacao).trim() : null,
            dtPagamento
        ]);

        const insertRes = await executeQuery(
            `INSERT INTO divisao_pagamento (id_pedido, id_usuario, valor_pago, forma_pagamento, observacao, dt_pagamento) VALUES ?`,
            [valoresInsert]
        );

        const novoSaldo = await recalcularSaldoPedido(id_pedido, id_estabelecimento);

        return res.status(201).json({
            sucesso: true,
            id_divisao: insertRes.insertId,
            vl_total: novoSaldo.vl_total,
            vl_pago: novoSaldo.vl_pago,
            vl_falta: novoSaldo.vl_falta,
            quitado: novoSaldo.vl_falta <= 0
        });
    } catch (err) {
        console.error("Erro ao registrar pagamento:", err);
        return res.status(500).json({ error: err.message });
    }
});

// 3) DELETE: Estorna/apaga um pagamento da divisao_pagamento e recalcula vl_falta
app.delete("/pedidos/:id_pedido/pagamentos/:id_divisao", token.ValidateJWT, async (req, res) => {
    const { id_pedido, id_divisao } = req.params;
    const id_estabelecimento = req.id_estabelecimento;

    try {
        const result = await executeQuery(
            `DELETE d FROM divisao_pagamento d
             INNER JOIN pedido p ON p.id_pedido = d.id_pedido
             WHERE d.id_divisao = ? AND d.id_pedido = ? AND p.id_estabelecimento = ?`,
            [id_divisao, id_pedido, id_estabelecimento]
        );

        if (result.affectedRows === 0) {
            return res.status(404).json({ error: "Pagamento não encontrado." });
        }

        const novoSaldo = await recalcularSaldoPedido(id_pedido, id_estabelecimento);

        return res.status(200).json({
            sucesso: true,
            vl_total: novoSaldo.vl_total,
            vl_pago: novoSaldo.vl_pago,
            vl_falta: novoSaldo.vl_falta,
            quitado: novoSaldo.vl_falta <= 0
        });
    } catch (err) {
        console.error("Erro ao remover pagamento:", err);
        return res.status(500).json({ error: err.message });
    }
});

  app.get("/configs", function (request, response) {

      let ssql = "select * from config ";

      db.query(ssql, function (err, result) {
          if (err) {
              return response.status(500).send(err);
          } else {
              return response.status(200).json(result[0]);
          }
      });

  });

  app.get("/usuarios/:id_usuario", token.ValidateJWT, (req, res) => {
    // O id_usuario vem da URL (params)
    const id_usuario = req.params.id_usuario;
    
    // IMPORTANTE: Pegamos o id do estabelecimento que o ValidateJWT injetou no req
    const id_estabelecimento = req.id_estabelecimento;

    // Filtramos pelo ID do usuário E pelo estabelecimento para garantir segurança total
    const sql = `
        SELECT id_usuario, nome, email, status, dt_cadastro 
        FROM usuario 
        WHERE id_usuario = ? AND id_estabelecimento = ?
    `;

    db.query(sql, [id_usuario, id_estabelecimento], (err, result) => {
        if (err) {
            console.error("Erro ao buscar usuário:", err);
            return res.status(500).json({ error: 'Erro no banco de dados' });
        }

        if (result.length === 0) {
            return res.status(404).json({ error: 'Usuário não encontrado ou acesso negado' });
        }

        // Retorna o primeiro registro encontrado
        res.json(result[0]);
    });
});

// Rota exclusiva para o Dashboard React buscar os dados e horários da loja logada
app.get("/dashboard/estabelecimento", token.ValidateJWT, async function (request, response) {
    const id_estabelecimento = request.id_estabelecimento;

    const ssql = `
        SELECT nome AS nome_empresa, rua, numero, cidade, estado, cep, logo AS logo_empresa,
               horario_abertura, horario_fechamento
        FROM estabelecimento
        WHERE id_estabelecimento = ?
    `;

    try {
        const result = await executeQuery(ssql, [id_estabelecimento]);
        if (result.length === 0) return response.status(404).json({ error: "Estabelecimento não encontrado" });
        const dados = result[0];
        // 7 dias ordenados de 0 (Domingo) a 6 (Sábado); dias sem registro vêm preenchidos com o horário fixo
        dados.horarios_semana = await carregarHorariosSemana(id_estabelecimento, dados.horario_abertura, dados.horario_fechamento);
        return response.status(200).json(dados);
    } catch (err) {
        return response.status(500).json({ error: err.message });
    }
});

// Salva os horários da semana da loja logada.
// Body: { horarios: [{ dia_semana, horario_abertura, horario_fechamento, fechado }] }
// Requer UNIQUE KEY (id_estabelecimento, dia_semana) em estabelecimento_horario para o ON DUPLICATE KEY UPDATE.
app.put("/dashboard/estabelecimento/horarios", token.ValidateJWT, async function (request, response) {
    try {
        const id_estabelecimento = request.id_estabelecimento;
        if (!id_estabelecimento) return response.status(400).json({ error: "Estabelecimento não identificado no token." });

        const lista = request.body && request.body.horarios;
        if (!Array.isArray(lista) || lista.length === 0) {
            return response.status(400).json({ error: "Informe a lista 'horarios' com ao menos um dia." });
        }

        const porDia = new Map();
        for (const h of lista) {
            const dia = Number(h && h.dia_semana);
            if (!Number.isInteger(dia) || dia < 0 || dia > 6) {
                return response.status(400).json({ error: "dia_semana inválido (use 0=Domingo até 6=Sábado)." });
            }
            const fechado = ehFechado(h.fechado);
            let abre = horaParaSegundos(h.horario_abertura) !== null ? normalizarHora(h.horario_abertura) : null;
            let fecha = horaParaSegundos(h.horario_fechamento) !== null ? normalizarHora(h.horario_fechamento) : null;
            if (!fechado && (!abre || !fecha)) {
                return response.status(400).json({ error: `Horário inválido para o dia ${dia} (use HH:MM).` });
            }
            if (fechado) { abre = abre || '00:00:00'; fecha = fecha || '00:00:00'; }
            porDia.set(dia, [id_estabelecimento, dia, abre, fecha, fechado ? 1 : 0]);
        }

        const linhas = [...porDia.values()];
        const placeholders = linhas.map(() => '(?, ?, ?, ?, ?)').join(', ');
        await executeQuery(
            `INSERT INTO estabelecimento_horario (id_estabelecimento, dia_semana, horario_abertura, horario_fechamento, fechado)
             VALUES ${placeholders}
             ON DUPLICATE KEY UPDATE horario_abertura = VALUES(horario_abertura),
                                     horario_fechamento = VALUES(horario_fechamento),
                                     fechado = VALUES(fechado)`,
            linhas.flat()
        );

        // Compatibilidade com o Delphi: estabelecimento.horario_abertura/fechamento recebem o horário do dia atual
        // (se hoje estiver fechado, o do próximo dia aberto; se a semana toda estiver fechada, não altera).
        const estab = (await executeQuery(
            "SELECT horario_abertura, horario_fechamento, fuso_horario_cidade FROM estabelecimento WHERE id_estabelecimento = ?",
            [id_estabelecimento]
        ))[0];

        const semana = await carregarHorariosSemana(
            id_estabelecimento,
            estab ? estab.horario_abertura : null,
            estab ? estab.horario_fechamento : null
        );

        if (estab) {
            const agora = agoraNoFuso(estab.fuso_horario_cidade);
            const hoje = semana[agora.diaSemana];
            let ref = null;
            if (!hoje.fechado) ref = { abertura: hoje.horario_abertura, fechamento: hoje.horario_fechamento };
            else {
                const t = avaliarHorarioAgora(semana, agora).turno;
                if (t) ref = { abertura: t.abertura, fechamento: t.fechamento };
            }
            if (ref) {
                await executeQuery(
                    "UPDATE estabelecimento SET horario_abertura = ?, horario_fechamento = ? WHERE id_estabelecimento = ?",
                    [ref.abertura, ref.fechamento, id_estabelecimento]
                );
            }
        }

        return response.status(200).json({ message: "Horários atualizados com sucesso.", horarios_semana: semana });
    } catch (err) {
        console.error('[Horarios] Erro ao salvar horários:', err);
        return response.status(500).json({ error: err.message });
    }
});

  // Rota para buscar a forma de pagamento de um pedido
app.get("/pedidos/:id_pedido", (req, res) => {
  const id_pedido = req.params.id_pedido;

  const sql = `
    SELECT forma_pagamento
    FROM pedido
    WHERE id_pedido = ?
  `;

  db.query(sql, [id_pedido], (err, result) => {
    if (err) {
      console.error('Erro no banco de dados:', err);
      return res.status(500).json({ error: 'Erro no banco de dados' });
    }

    if (result.length === 0) {
      return res.status(404).json({ error: 'Pedido não encontrado' });
    }

    // Retorna só a forma de pagamento
    res.json({ forma_pagamento: result[0].forma_pagamento });
  });
});


app.post('/usuarios', (req, res) => {
    // Pegamos os dados do corpo da requisição
    const { nome, email, senha, id_estabelecimento, tipo } = req.body;

    // Validação básica
    if (!nome || !email || !senha || !id_estabelecimento) {
        return res.status(400).json({ error: 'Campos obrigatórios faltando' });
    }

    // O 'tipo' aqui é opcional, se não vier, vira 'padrao'
    const tipoFinal = tipo || 'padrao';

    const sql = `
        INSERT INTO usuario (nome, email, senha, dt_cadastro, status, id_estabelecimento, tipo) 
        VALUES (?, ?, ?, NOW(), 'A', ?, ?)
    `;

    db.query(sql, [nome, email, senha, id_estabelecimento, tipoFinal], (err, result) => {
        if (err) {
            console.error("Erro ao cadastrar usuário:", err);
            return res.status(500).json({ error: 'Erro ao cadastrar usuário' });
        }
        
        // Retornamos os dados criados (menos a senha por segurança)
        res.status(201).json({ 
            id_usuario: result.insertId, 
            nome, 
            email, 
            tipo: tipoFinal,
            id_estabelecimento 
        });
    });
});

// Tela inicial do painel web por função (o React lê "rota_inicial" do JWT).
// Atendente cai direto em /pagar-motoboy; as demais funções seguem o fluxo normal (null).
function rotaInicialPorFuncao(funcao) {
    return String(funcao || '').trim().toLowerCase() === 'atendente' ? '/pagar-motoboy' : null;
}

 app.post("/login", function (req, res) {
    const { email, senha } = req.body;

    if (!email || !senha)
        return res.status(400).json({ error: "Email e senha obrigatórios" });

    const ssql = `
        SELECT
            u.id_usuario,
            u.nome,
            u.email,
            u.senha,
            u.tipo,
            u.funcao,
            u.status,
            u.placa,
            u.id_estabelecimento,
            e.nome AS nome_estabelecimento,
            u.dt_cadastro,
            e.logo AS url_logo,
            e.qtd_mesas
        FROM usuario u
        LEFT JOIN estabelecimento e
            ON e.id_estabelecimento = u.id_estabelecimento
        WHERE u.email = ?
    `;

    db.query(ssql, [email], function (err, result) {
        if (err) {
            console.error("Erro SQL /login:", err);
            return res.status(500).json({ error: "Erro no banco" });
        }

        if (result.length > 0) {
            const usuario = result[0];

            if (senha === usuario.senha) {
                const token = jwt.sign(
                    {
                        id_usuario: usuario.id_usuario,
                        nome: usuario.nome,
                        tipo: usuario.tipo,
                        funcao: usuario.funcao || "geral",
                        rota_inicial: rotaInicialPorFuncao(usuario.funcao),
                        id_estabelecimento: usuario.id_estabelecimento,
                        qtd_mesas: usuario.qtd_mesas
                    },
                    process.env.JWT_SECRET,
                    { expiresIn: "30d" }
                );

                return res.status(200).json({
                    id_usuario: usuario.id_usuario,
                    id_motorista: usuario.id_usuario,
                    nome: usuario.nome,
                    email: usuario.email,
                    tipo: usuario.tipo,
                    funcao: usuario.funcao || "geral",
                    status: usuario.status,
                    placa: usuario.placa || "",
                    id_estabelecimento: usuario.id_estabelecimento,
                    nome_estabelecimento: usuario.nome_estabelecimento,
                    dt_cadastro: usuario.dt_cadastro,
                    url_logo: usuario.url_logo,
                    qtd_mesas: usuario.qtd_mesas,
                    token: token
                });
            } else {
                return res.status(401).json({ error: "Senha incorreta" });
            }
        } else {
            return res.status(404).json({ error: "Usuário não encontrado" });
        }
    });
});


// versao 2

// --- HISTÓRICO: ÚLTIMOS 3 DIAS COM LIMITE ---
app.get("/corridas", token.ValidateJWT, async function (req, res) {
    let placa = req.query.placa || req.headers['placa'];

    if (!placa && req.id_usuario) {
        try {
            const rows = await executeQuery("SELECT placa FROM usuario WHERE id_usuario = ?", [req.id_usuario]);
            if (rows.length > 0 && rows[0].placa) {
                placa = rows[0].placa;
            }
        } catch (e) {
            console.error("Erro ao buscar placa:", e);
        }
    }

    if (!placa) {
        return res.status(400).json({ error: "Este motorista não possui placa cadastrada no sistema." });
    }

    // 🔒 Filtra apenas os últimos 3 dias e limita aos 50 mais recentes
    const ssql = `
        SELECT 
            p.id_pedido,
            p.id_pedido AS id_corrida,
            p.nome_cliente,
            p.nome_cliente AS nome,
            DATE_FORMAT(p.dt_pedido, '%d/%m/%Y %H:%i') AS dt_pedido,
            DATE_FORMAT(p.dt_pedido, '%d/%m/%Y %H:%i') AS dt_cadastro,
            COALESCE(e.nome, 'Lanchonete') AS nome_estabelecimento,
            COALESCE(e.nome, 'Lanchonete') AS origem,
            COALESCE(NULLIF(p.endereco_entrega, ''), IF(p.vl_entrega > 0 OR p.local_consumo IN ('ENTREGA','DELIVERY'), 'Endereço no WhatsApp', 'Retirada no local')) AS endereco_entrega,
            COALESCE(NULLIF(p.endereco_entrega, ''), IF(p.vl_entrega > 0 OR p.local_consumo IN ('ENTREGA','DELIVERY'), 'Endereço no WhatsApp', 'Retirada no local')) AS destino,
            p.vl_entrega,
            p.vl_entrega AS vl_corrida,
            p.vl_total,
            p.status,
            p.forma_pagamento
        FROM pedido p
        LEFT JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
        WHERE p.status = 'F' 
          AND p.placa = ?
          AND p.dt_pedido >= DATE_SUB(NOW(), INTERVAL 3 DAY)
        ORDER BY p.dt_pedido DESC
        LIMIT 50
    `;

    db.query(ssql, [placa], function (err, result) {
        if (err) {
            console.error("Erro ao listar histórico:", err);
            return res.status(500).json({ error: err.message });
        }
        return res.status(200).json(result);
    });
});

// --- 1. ATUALIZAR STATUS E LOCALIZAÇÃO GPS DO MOTOBOY ---
app.put("/motoristas/status", token.ValidateJWT, function (req, res) {
    const { status, latitude, longitude } = req.body;
    const id_usuario = req.id_usuario;

    if (!id_usuario) {
        return res.status(400).json({ error: "Usuário não identificado no token." });
    }

    // Atualiza na tabela motorista vinculada ao id_usuario
    const ssql = `
        UPDATE motorista 
        SET status_trabalho = COALESCE(?, status_trabalho), 
            latitude = COALESCE(?, latitude), 
            longitude = COALESCE(?, longitude)
        WHERE id_usuario = ?
    `;

    db.query(ssql, [status || 'online', latitude || null, longitude || null, id_usuario], (err, result) => {
        if (err) {
            console.error("Erro ao atualizar status do motorista:", err);
            return res.status(500).json({ error: err.message });
        }
        return res.status(200).json({ message: "Status e localização atualizados com sucesso!" });
    });
});

// --- 2. BUSCAR ENTREGAS DISPONÍVEIS (O app chama a cada poucos segundos quando está Online) ---
app.get("/corridas/ofertas", token.ValidateJWT, function (req, res) {
    // Busca pedidos que estão em produção ou prontos para entrega, sem motoboy atribuído
    const ssql = `
        SELECT 
            p.id_pedido AS id_corrida,
            p.id_pedido AS id_fila,
            p.nome_cliente AS nome,
            COALESCE(e.nome, 'Lanchonete') AS origem,
            COALESCE(p.endereco_entrega, 'Endereço não informado') AS destino,
            COALESCE(p.nome_cliente, '') AS whatsapp,
            p.vl_entrega AS vl_corrida
        FROM pedido p
        LEFT JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
        WHERE p.status IN ('P', 'E') 
          AND (p.placa IS NULL OR p.placa = '')
          AND p.local_consumo = 'DELIVERY'
        ORDER BY p.id_pedido ASC
        LIMIT 1
    `;

    db.query(ssql, (err, rows) => {
        if (err) {
            console.error("Erro ao buscar ofertas de entrega:", err);
            return res.status(500).json({ error: err.message });
        }
        // Retorna a lista (se não tiver nada, devolve [] com status 200 sem travar)
        return res.status(200).json(rows);
    });
});

// --- 3. ACEITAR / INICIAR / FINALIZAR A ENTREGA ---
app.put("/corridas/:id_corrida/status", token.ValidateJWT, async function (req, res) {
    const id_pedido = req.params.id_corrida;
    const { status } = req.body;
    const id_usuario = req.id_usuario;

    try {
        // Busca a placa do motoboy logado
        let placa = null;
        const mot = await executeQuery("SELECT placa FROM motorista WHERE id_usuario = ?", [id_usuario]);
        if (mot.length > 0) {
            placa = mot[0].placa;
        }

        // Mapeia o status do app de mototáxi para o status do seu sistema 99Burger:
        // 'aceita' / 'iniciada' -> status 'E' (Saiu para entrega) e vincula a placa
        // 'encerrada'          -> status 'F' (Finalizado)
        // 'cancelada'          -> remove a placa para outro motoboy pegar
        let novoStatus = 'E';
        let updatePlaca = placa;

        if (status === 'encerrada') {
            novoStatus = 'F';
        } else if (status === 'cancelada') {
            novoStatus = 'P';
            updatePlaca = null; // Libera o pedido para outro motoboy
        }

        const sql = "UPDATE pedido SET status = ?, placa = ? WHERE id_pedido = ? AND status <> 'C'";
        const updCorrida = await executeQuery(sql, [novoStatus, updatePlaca, id_pedido]);

        // Pedido cancelado não é atualizado acima, então também não pode gerar débito
        if (novoStatus === 'F' && updCorrida.affectedRows > 0) {
            try {
                await registrarDebitoRepasse(id_pedido);
            } catch (ledgerErr) {
                console.error(`[Ledger] Erro ao registrar repasse (corrida ${id_pedido}):`, ledgerErr.message);
            }
        }

        return res.status(200).json({ message: "Status da corrida atualizado com sucesso!" });
    } catch (e) {
        console.error("Erro ao atualizar status da corrida:", e);
        return res.status(500).json({ error: e.message });
    }
});

// --- 4. DASHBOARD DO MOTOBOY: GANHOS DO DIA ---
app.get("/motoristas/resumo", token.ValidateJWT, async function (req, res) {
    const id_usuario = req.id_usuario;

    try {
        const mot = await executeQuery("SELECT placa FROM motorista WHERE id_usuario = ?", [id_usuario]);
        if (mot.length === 0 || !mot[0].placa) {
            return res.status(404).json({ error: "Motorista não encontrado." });
        }

        const placa = mot[0].placa;

        const ssql = `
            SELECT 
                COUNT(*) AS total_entregas_hoje,
                COALESCE(SUM(vl_entrega), 0) AS total_ganho_hoje
            FROM pedido
            WHERE placa = ?
              AND status = 'F'
              AND DATE(dt_pedido) = CURDATE()
        `;

        const dados = await executeQuery(ssql, [placa]);
        return res.status(200).json(dados[0]);
    } catch (e) {
        console.error("Erro no resumo do motoboy:", e);
        return res.status(500).json({ error: e.message });
    }
});


// 1. Retorna todas as notificações ativas ('A') do estabelecimento logado
app.get("/notificacoes", token.ValidateJWT, function (request, response) {
    const id_estabelecimento = request.id_estabelecimento;

    const ssql = `
        SELECT id_notificacao, id_usuario, mensagem, status, dt_criacao,
               id_estabelecimento, tipo, id_produto, id_pedido
        FROM notificacoes
        WHERE status = 'A'
          AND id_estabelecimento = ?
          AND tipo = 'CARDAPIO_DIGITAL'
        ORDER BY id_notificacao ASC
    `;

    db.query(ssql, [id_estabelecimento], function (err, result) {
        if (err) {
            return response.status(500).json({ error: err.message });
        }

        console.log("JSON enviado para o Delphi:", result);
        return response.status(200).json(result);
    });
});
app.put("/notificacoes/:id", token.ValidateJWT, function (request, response) {
    const id_notificacao = request.params.id;
    const id_estabelecimento = request.id_estabelecimento;

    const ssql = `
        UPDATE notificacoes
           SET status = 'L'
         WHERE id_notificacao = ?
           AND id_estabelecimento = ?
    `;

    db.query(ssql, [id_notificacao, id_estabelecimento], function (err) {
        if (err) {
            return response.status(500).json({ error: err.message });
        }
        return response.status(200).json({ ok: true });
    });
});

app.post('/notificacoes/publico', async (req, res) => {

    const { id_estabelecimento, mensagem, id_pedido, id_produto } = req.body;

    if (!id_estabelecimento || !mensagem) {
        return res.status(400).json({
            error: 'Campos obrigatórios: id_estabelecimento e mensagem.'
        });
    }

    // Rede de segurança: se já existe notificação desse pedido, não cria outra
    if (id_pedido) {
        try {
            const existente = await executeQuery(
                `SELECT id_notificacao FROM notificacoes
                  WHERE id_pedido = ? AND id_estabelecimento = ? AND tipo = 'CARDAPIO_DIGITAL'
                  LIMIT 1`,
                [id_pedido, id_estabelecimento]
            );
            if (existente.length > 0) {
                return res.status(200).json({
                    ok: true,
                    id_notificacao: existente[0].id_notificacao,
                    duplicado: true
                });
            }
        } catch (e) {
            console.error('Erro ao checar notificação existente:', e.message);
        }
    }

    // 🔒 Trava: pedido Pix só gera notificação (alarme no Delphi) se o pagamento estiver APROVADO
    if (id_pedido) {
        try {
            const ped = await executeQuery(
                `SELECT p.status, p.mp_payment_id, p.forma_pagamento, e.mp_access_token
                   FROM pedido p
                   INNER JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
                  WHERE p.id_pedido = ? AND p.id_estabelecimento = ?
                  LIMIT 1`,
                [id_pedido, id_estabelecimento]
            );

            if (ped.length > 0) {
                const pedido = ped[0];

                // Cliente cancelou antes da notificação chegar: não alarma o atendente
                if (pedido.status === 'C') {
                    return res.status(409).json({ error: 'Pedido cancelado pelo cliente.', cancelado: true });
                }
                const ehPix = pedido.forma_pagamento && pedido.forma_pagamento.toUpperCase().includes('PIX');

                if (ehPix && pedido.mp_payment_id) {
                    const tokenMP = pedido.mp_access_token || process.env.MP_ACCESS_TOKEN;
                    const consulta = await axios.get(
                        `https://api.mercadopago.com/v1/payments/${pedido.mp_payment_id}`,
                        { headers: { Authorization: `Bearer ${tokenMP}` } }
                    );

                    if (consulta.data.status !== 'approved') {
                        return res.status(409).json({
                            error: 'Pix ainda não foi pago. Notificação não enviada.',
                            mp_status: consulta.data.status
                        });
                    }

                    // aproveita e marca como aprovado no pedido
                    await executeQuery(
                        'UPDATE pedido SET mp_status = ? WHERE id_pedido = ?',
                        ['approved', id_pedido]
                    );
                }
            }
        } catch (e) {
            console.error('Erro ao validar pagamento Pix antes de notificar:', e.response?.data || e.message);
            return res.status(500).json({ error: 'Não foi possível validar o pagamento Pix.' });
        }
    }

    const sql = `
        INSERT INTO notificacoes
        (
            id_usuario,
            mensagem,
            status,
            dt_criacao,
            id_estabelecimento,
            tipo,
            id_produto,
            id_pedido
        )
        VALUES
        (
            0,
            ?,
            'A',
            NOW(),
            ?,
            'CARDAPIO_DIGITAL',
            ?,
            ?
        )
    `;

    const valores = [
        mensagem,
        id_estabelecimento,
        id_produto || null,
        id_pedido || null
    ];

    db.query(sql, valores, (err, result) => {

        if(err){
            console.error(err);

            return res.status(500).json({
                error: err.message
            });
        }

        res.status(201).json({
            ok:true,
            id_notificacao: result.insertId
        });

    });

});

app.get("/estabelecimentos/:slug", function (request, response) {
    const { slug } = request.params;

    const ssql = `
        SELECT *
        FROM estabelecimento
        WHERE LOWER(TRIM(slug)) = ?
        LIMIT 1
    `;

    db.query(ssql, [normalizarSlug(slug)], function (err, result) {
        if (err) {
            return response.status(500).json({
                error: "Erro ao buscar estabelecimento: " + err.message
            });
        }

        if (result.length === 0) {
            return response.status(404).json({
                error: "Estabelecimento não encontrado."
            });
        }

        return response.status(200).json(result[0]);
    });
});

app.post('/pedidos/:id/atualizar_impressao', token.ValidateJWT, (req, res) => {
    const id_pedido = req.params.id;
    const id_estabelecimento = req.id_estabelecimento; 
    const { numero_impressoes_desejadas, numero_impressoes_realizadas } = req.body;

    // --- SUA NOVA VALIDAÇÃO NA LINHA 1106 ---
    if (numero_impressoes_desejadas === undefined) {
        return res.status(400).json({ error: 'Faltando dados de impressão' });
    }
    // ----------------------------------------

    const sql = `
        UPDATE pedido 
        SET numero_impressoes_desejadas = ?, numero_impressoes_realizadas = ? 
        WHERE id_pedido = ? AND id_estabelecimento = ?`;

    db.query(sql, [numero_impressoes_desejadas, numero_impressoes_realizadas, id_pedido, id_estabelecimento], (err, result) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ message: 'Status de impressão atualizado' });
    });
});

  // Adicionar ou atualizar impressora
  // POST /impressora - Registra ou Atualiza (Upsert)
app.post('/impressora', token.ValidateJWT, (req, res) => {
    const id_estabelecimento = req.id_estabelecimento;
    const { tipo, ip } = req.body;

    if (!tipo || !ip) {
        return res.status(400).json({ error: 'Campos obrigatórios faltando' });
    }

    // Usando ON DUPLICATE KEY UPDATE para garantir que só exista uma linha por estabelecimento
    const sql = `
        INSERT INTO impressora (ip, tipo, id_estabelecimento) 
        VALUES (?, ?, ?)
        ON DUPLICATE KEY UPDATE ip = ?, tipo = ?
    `;

    db.query(sql, [ip, tipo, id_estabelecimento, ip, tipo], (err) => {
        if (err) return res.status(500).json({ error: err.message });
        return res.json({ message: 'Impressora registrada/atualizada com sucesso' });
    });
});

  // GET /impresora
  app.get("/impressora", token.ValidateJWT, (req, res) => {
    const id_est = req.id_estabelecimento; // Vem do Token!
    const sql = "SELECT * FROM impressora WHERE id_estabelecimento = ?";
    
    db.query(sql, [id_est], (err, result) => {
        if (err) return res.status(500).send(err);
        res.status(200).json(result);
    });
});

// PUT /impressora - Atualiza especificamente a impressora do dono do Token
app.put("/impressora", token.ValidateJWT, (req, res) => {
    const id_est = req.id_estabelecimento; // Vem do Token!
    const { tipo, ip } = req.body;

    // Tenta atualizar. Se não existir, você pode fazer um INSERT (Upsert)
    const sql = `INSERT INTO impressora (id_estabelecimento, tipo, ip) 
                 VALUES (?, ?, ?) 
                 ON DUPLICATE KEY UPDATE tipo = ?, ip = ?`;

    db.query(sql, [id_est, tipo, ip, tipo, ip], (err, result) => {
        if (err) return res.status(500).send(err);
        res.status(200).json({ message: "Impressora atualizada" });
    });
});

  app.get('/horario', (req, res) => {
      const now = new Date();

      const yyyy = now.getFullYear();
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const dd = String(now.getDate()).padStart(2, '0');
      const hh = String(now.getHours()).padStart(2, '0');
      const min = String(now.getMinutes()).padStart(2, '0');
      const ss = String(now.getSeconds()).padStart(2, '0');

      const dataServidor = `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss}`;

      res.json({ data: dataServidor });
  });


// Comissão do caixa: acha o cliente do WhatsApp quando a atendente lança sem vincular o telefone.
// Só confirma quem mandou mensagem para a loja nas últimas WA_JANELA_COMISSAO_H horas.
const WA_JANELA_COMISSAO_H = 6;
async function waIdentificarClientePdv(idEstab, p) {
    try {
        await waTabelasProntas;
        const contatos = await executeQuery(
            `SELECT telefone, nome_whatsapp FROM whatsapp_contato_recente
              WHERE id_estabelecimento = ? AND ultima_mensagem_em >= NOW() - INTERVAL ? HOUR`,
            [idEstab, WA_JANELA_COMISSAO_H]
        );
        if (!contatos.length) return null;

        // 1) Nome completo idêntico (2+ palavras) e único entre os contatos recentes
        const limpar = (n) => semAcento(n).replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
        const nome = limpar(p.nome_cliente);
        if (nome.includes(' ')) {
            const iguais = contatos.filter(c => limpar(c.nome_whatsapp) === nome);
            if (iguais.length === 1) return { telefone: iguais[0].telefone, motivo: 'nome' };
        }

        // 2) Mesmo endereço (com número) de um pedido anterior, cujo telefone mandou mensagem agora
        const numero = numeroDoEndereco(p.endereco_entrega);
        if (numero && numero !== 'sn') {
            const chave = chaveEnderecoCompleto(p.endereco_entrega);
            const antigos = await executeQuery(
                `SELECT fone_cliente, endereco_entrega FROM pedido
                  WHERE id_estabelecimento = ? AND fone_cliente IS NOT NULL AND fone_cliente <> ''
                    AND endereco_entrega IS NOT NULL
                  ORDER BY id_pedido DESC LIMIT 1000`,
                [idEstab]
            );
            const recentes = new Set(contatos.flatMap(c => waVariantesBR(c.telefone)));
            const achado = antigos.find(a => chaveEnderecoCompleto(a.endereco_entrega) === chave
                && recentes.has(waNormalizarTelefone(a.fone_cliente)));
            if (achado) return { telefone: waNormalizarTelefone(achado.fone_cliente), motivo: 'endereco' };
        }
    } catch (e) {
        console.error('[Comissão] Falha ao identificar cliente do WhatsApp:', e.message);
    }
    return null;
}

// ===================================================================================
// MESAS: estado leve para sincronia entre aparelhos + trava contra mesa duplicada
// ===================================================================================
app.get('/mesas/estado', token.ValidateJWT, async (req, res) => {
    try {
        const rows = await executeQuery(
            `SELECT numero_mesa, id_pedido, vl_total, numero_pessoas, nome_cliente, status
               FROM pedido
              WHERE id_estabelecimento = ? AND numero_mesa > 0 AND status IN ('A', 'P')
              ORDER BY numero_mesa, id_pedido`,
            [req.id_estabelecimento]
        );
        const mesas = rows.map(r => ({
            numero_mesa: Number(r.numero_mesa),
            id_pedido: r.id_pedido,
            vl_total: Number(r.vl_total) || 0,
            numero_pessoas: r.numero_pessoas,
            nome_cliente: r.nome_cliente,
            status: r.status
        }));

        // versao = qtd-total(centavos)-maior id-hash. O hash pega troca de mesa, nome, pessoas e status.
        const somaCentavos = mesas.reduce((acc, m) => acc + emCentavos(m.vl_total), 0);
        const maiorId = mesas.reduce((acc, m) => Math.max(acc, m.id_pedido), 0);
        const hash = crypto.createHash('sha1').update(JSON.stringify(mesas)).digest('hex').slice(0, 10);

        res.set('Cache-Control', 'no-store');
        return res.json({ versao: `${mesas.length}-${somaCentavos}-${maiorId}-${hash}`, mesas });
    } catch (err) {
        console.error('[Mesas] Erro ao buscar estado:', err);
        return res.status(500).json({ error: 'Erro ao buscar o estado das mesas.' });
    }
});

// Fila em memória por loja+mesa: duas aberturas simultâneas são atendidas uma de cada vez.
// Vale para UMA instância do Node (com cluster/várias instâncias seria preciso travar no banco).
const travasMesa = new Map();
async function travarMesa(chave) {
    const anterior = travasMesa.get(chave) || Promise.resolve();
    let soltar;
    const minha = new Promise(resolve => { soltar = resolve; });
    travasMesa.set(chave, minha);
    await anterior;
    return () => {
        if (travasMesa.get(chave) === minha) travasMesa.delete(chave);
        soltar();
    };
}

// Lança itens/pagamentos na conta já aberta da mesa. Retorna null se não houver conta ativa.
async function anexarNaMesaAberta(idEstab, numeroMesa, p, idUsuario, dtBrasilia) {
    const abertos = await executeQuery(
        `SELECT id_pedido FROM pedido
          WHERE id_estabelecimento = ? AND numero_mesa = ? AND status IN ('A', 'P')
          ORDER BY id_pedido LIMIT 1`,
        [idEstab, numeroMesa]
    );
    if (!abertos.length) return null;

    const idPedido = abertos[0].id_pedido;
    const itens = Array.isArray(p.itens) ? p.itens : [];
    const pagamentos = (Array.isArray(p.pagamentos) ? p.pagamentos : [])
        .filter(pg => Number(pg.valor_pago) > 0 && pg.forma_pagamento);

    const anexou = await comPedidoTravado(idPedido, idEstab, async (conn, pedido) => {
        // Fechada/cancelada entre a busca e a trava: quem chamou abre uma conta nova
        if (!['A', 'P'].includes(String(pedido.status).toUpperCase())) return false;

        if (itens.length || pagamentos.length) {
            const bloqueio = motivoBloqueioEdicao(pedido);
            if (bloqueio) throw erroHttp(409, bloqueio);
        }
        if (itens.length) {
            await queryConn(conn,
                'INSERT INTO pedido_item (id_pedido, id_produto, qtd, vl_unitario, vl_total, observacao) VALUES ?',
                [itens.map(i => [idPedido, i.id_produto, i.qtd, i.vl_unitario, i.vl_total, i.observacao || null])]);
            await recalcularTotaisPedidoConn(conn, pedido);
        }
        if (pagamentos.length) {
            await queryConn(conn,
                'INSERT INTO divisao_pagamento (id_pedido, id_usuario, valor_pago, forma_pagamento, observacao, dt_pagamento) VALUES ?',
                [pagamentos.map(pg => [
                    idPedido,
                    pg.id_usuario || idUsuario || null,
                    Number(Number(pg.valor_pago).toFixed(2)),
                    String(pg.forma_pagamento).trim(),
                    pg.observacao ? String(pg.observacao).trim() : null,
                    dtBrasilia
                ])]);
        }
        return true;
    });
    if (!anexou) return null;

    return { id_pedido: idPedido, ...(await recalcularSaldoPedido(idPedido, idEstab)) };
}

  app.post('/pedidos', token.ValidateJWT, async (req, res) => {
    const p = req.body;
    const idEstab = p.id_estabelecimento || req.id_estabelecimento;
    const vlTotal = Math.max(0, Number(p.vl_total) || 0);
    // WhatsApp vinculado pela atendente (lista de contatos recentes): guarda só dígitos com DDI 55
    const foneNormPdv = waNormalizarTelefone(p.fone_cliente);
    const foneClientePdv = waTelefoneValido(foneNormPdv) ? foneNormPdv : null;
    // Pedido atendido pelo WhatsApp (telefone vinculado ou origem WhatsApp) gera comissão no ledger.
    // Sufixo aleatório: o session_id abre o histórico e o cancelamento públicos, não pode ser adivinhável.
    // Mesa / consumo no local nunca paga comissão, mesmo com telefone vinculado.
    const consumoNoLocal = Number(p.numero_mesa) > 0 || /MESA|LOCAL/i.test(String(p.local_consumo || ''));
    let veioDoWhatsApp = !consumoNoLocal
        && (!!foneClientePdv || String(p.origem || '').trim().toLowerCase() === 'whatsapp');
    // Atendente não vinculou: o servidor confere sozinho (só marca a comissão, não envia mensagem)
    if (!consumoNoLocal && !veioDoWhatsApp) {
        const achado = await waIdentificarClientePdv(idEstab, p);
        if (achado) {
            veioDoWhatsApp = true;
            console.log(`[Comissão] Pedido do caixa reconhecido como WhatsApp por ${achado.motivo}: final ${achado.telefone.slice(-4)}`);
        }
    }
    const sessionIdPdv = veioDoWhatsApp ? `wa-${crypto.randomUUID()}` : null;
    const numeroMesa = Number(p.numero_mesa) || 0;
    let liberarMesa = null;

    try {
        const agora = new Date();
        agora.setHours(agora.getHours() - 3);
        const dtPedidoBrasilia = agora.toISOString().slice(0, 19).replace('T', ' ');

        // Mesa já aberta (ex.: outro garçom acabou de abrir): lança na mesma conta
        if (numeroMesa > 0) {
            liberarMesa = await travarMesa(`${idEstab}:${numeroMesa}`);
            const existente = await anexarNaMesaAberta(idEstab, numeroMesa, p, p.id_usuario || req.id_usuario, dtPedidoBrasilia);
            if (existente) {
                return res.status(201).json({
                    id_pedido: existente.id_pedido,
                    vl_total: existente.vl_total,
                    vl_pago: existente.vl_pago,
                    vl_falta: existente.vl_falta,
                    mesa_existente: true,
                    message: "Pedido salvo com sucesso"
                });
            }
        }

        const result = await executeQuery(
            `INSERT INTO pedido 
            (id_usuario, id_estabelecimento, nome_cliente, vl_subtotal, vl_entrega, forma_pagamento, vl_total, vl_falta, numero_mesa, numero_pessoas, status, dt_pedido, endereco_entrega, observacao, dinheiro, troco, local_consumo, fone_cliente, session_id, rota, vl_comissao, mp_status)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0.00,NULL)`,
            [
                p.id_usuario || req.id_usuario,
                idEstab,
                p.nome_cliente || '-',
                p.vl_subtotal || 0,
                p.vl_entrega || 0,
                p.forma_pagamento || null,
                vlTotal,
                vlTotal,
                p.numero_mesa || null,
                p.numero_pessoas || null,
                'A',
                dtPedidoBrasilia,
                p.endereco_entrega || null,
                p.observacao || null,
                p.dinheiro || 0,
                p.troco || 0,
                p.local_consumo || null,
                foneClientePdv,
                sessionIdPdv,
                p.rota || null
            ]
        );

        const idPedido = result.insertId;

        // Entrega: vincula o motoboy (payload ou primeiro online) para o repasse automático
        await vincularMotoboyAoPedido(idPedido, idEstab, p.vl_entrega, p.local_consumo, p.id_motorista);

        // 1. Grava os itens do pedido
        if (Array.isArray(p.itens) && p.itens.length > 0) {
            const itens = p.itens.map(i => [
                idPedido, i.id_produto, i.qtd, i.vl_unitario, i.vl_total, i.observacao || null
            ]);

            await executeQuery(
                `INSERT INTO pedido_item (id_pedido, id_produto, qtd, vl_unitario, vl_total, observacao) VALUES ?`,
                [itens]
            );
        }

        // 2. Opcional: se já vierem pagamentos parciais juntos, grava tudo na divisao_pagamento e recalcula vl_falta
        let saldo = { vl_total: vlTotal, vl_pago: 0, vl_falta: vlTotal };
        if (Array.isArray(p.pagamentos) && p.pagamentos.length > 0) {
            const pagamentosValidos = p.pagamentos
                .filter(pg => Number(pg.valor_pago) > 0 && pg.forma_pagamento)
                .map(pg => [
                    idPedido,
                    pg.id_usuario || p.id_usuario || req.id_usuario || null,
                    Number(Number(pg.valor_pago).toFixed(2)),
                    String(pg.forma_pagamento).trim(),
                    pg.observacao ? String(pg.observacao).trim() : null,
                    dtPedidoBrasilia
                ]);

            if (pagamentosValidos.length > 0) {
                await executeQuery(
                    `INSERT INTO divisao_pagamento (id_pedido, id_usuario, valor_pago, forma_pagamento, observacao, dt_pagamento) VALUES ?`,
                    [pagamentosValidos]
                );
                saldo = await recalcularSaldoPedido(idPedido, idEstab) || saldo;
            }
        }

        // Preenche vl_comissao já na criação dos pedidos de WhatsApp
        if (sessionIdPdv) await sincronizarComissaoPedido(idPedido);

        // WhatsApp (resumo + Pix + link de localização): em segundo plano, nunca atrasa nem derruba o pedido
        if (foneClientePdv) {
            const querPix = [p.gerar_pix_online, p.pix_online].some(v => v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true');
            setImmediate(() => {
                waEnviarPedidoPdv(idEstab, idPedido, { gerarPix: querPix })
                    .catch(e => console.error('[WhatsApp] Falha ao enviar pedido do PDV:', e.message));
            });
        }

        return res.status(201).json({
            id_pedido: idPedido,
            vl_total: saldo.vl_total,
            vl_pago: saldo.vl_pago,
            vl_falta: saldo.vl_falta,
            message: "Pedido salvo com sucesso"
        });

    } catch (e) {
        console.error(e);
        return res.status(e.httpStatus || 500).json({ error: e.message });
    } finally {
        if (liberarMesa) liberarMesa();
    }
});

app.post('/pedidos/:id/itens', token.ValidateJWT, async (req, res) => {
    const id_pedido = parseInt(req.params.id, 10);
    const { itens } = req.body;
    const idEstab = req.id_estabelecimento; // sempre do token, nunca do body

    if (!id_pedido || !Array.isArray(itens) || !itens.length || !idEstab) {
        return res.status(400).json({ error: 'Dados incompletos para adicionar itens.' });
    }

    try {
        const totais = await comPedidoTravado(id_pedido, idEstab, async (conn, pedido) => {
            const bloqueio = motivoBloqueioEdicao(pedido);
            if (bloqueio) throw erroHttp(409, bloqueio);

            const valores = itens.map(i => [
                id_pedido, i.id_produto, i.qtd, i.vl_unitario, i.vl_total, i.observacao || null
            ]);
            await queryConn(conn,
                'INSERT INTO pedido_item (id_pedido, id_produto, qtd, vl_unitario, vl_total, observacao) VALUES ?',
                [valores]);
            return recalcularTotaisPedidoConn(conn, pedido);
        });

        const saldo = await recalcularSaldoPedido(id_pedido, idEstab);
        const rows = await executeQuery(
            'SELECT local_consumo FROM pedido WHERE id_pedido = ? AND id_estabelecimento = ?',
            [id_pedido, idEstab]
        );

        return res.status(201).json({
            message: 'Itens adicionados com sucesso',
            novo_total: totais.total,
            vl_falta: saldo ? saldo.vl_falta : totais.total,
            local: rows.length ? rows[0].local_consumo : null
        });
    } catch (err) {
        return responderErroEdicao(res, err, 'Erro ao adicionar itens:');
    }
});

// Cache em memória de pedidos públicos recém-criados (chave de idempotência -> Promise do id_pedido).
// Se o mesmo checkout chegar duas vezes (duplo clique, retry de rede), a 2ª chamada
// recebe o MESMO pedido em vez de criar outro.
const pedidosPublicosRecentes = new Map();
const TTL_IDEMPOTENCIA_MS = 10 * 60 * 1000;

// ===================================================================================
// OFERTA NA SACOLA (order bump)
// A) abaixo do mínimo do brinde ativo: sugere até 3 itens a preço normal
// B) subtotal >= 80% do ticket médio do cliente: 1 item com 10% OFF, de tipo diferente do que domina a sacola
// ===================================================================================
const OFERTA_TICKET_PADRAO = 25;   // só para quem nunca finalizou pedido
const OFERTA_TOLERANCIA = 0.8;     // vale a partir de 80% do ticket médio

// Ticket médio individual (AVG do subtotal dos pedidos finalizados daquele telefone, nesta loja)
async function ticketMedioCliente(idEstab, telefone) {
    const fone = waNormalizarTelefone(telefone);
    if (!waTelefoneValido(fone)) return OFERTA_TICKET_PADRAO;
    const fones = waVariantesBR(fone);
    const linhas = await executeQuery(
        `SELECT fone_cliente,
                COALESCE(NULLIF(vl_subtotal, 0), vl_total - COALESCE(vl_entrega, 0)) AS subtotal
           FROM pedido
          WHERE id_estabelecimento = ? AND status = 'F' AND ${SQL_FONE8}`,
        [idEstab, fones[0].slice(-8)]);
    const valores = linhas
        .filter(p => waMesmoFone(p.fone_cliente, fones))
        .map(p => Number(p.subtotal))
        .filter(v => v > 0);
    if (!valores.length) return OFERTA_TICKET_PADRAO;
    return Math.round(valores.reduce((a, v) => a + v, 0) / valores.length * 100) / 100;
}

const ofertaMinimoCentavos = (meta) => Math.round(emCentavos(meta) * OFERTA_TOLERANCIA);
// Nenhuma oferta da loja passa de 10% OFF
const OFERTA_DESCONTO_MAX = 10;
const OFERTA_TAG = 'DESCONTO_BUMP';      // oferta exclusiva da sacola (10% OFF)
const OFERTA_OBS = 'OFERTA 10% OFF';
const OFERTA_FAV_TAG = 'DESCONTO_10';   // favorito que fecha a meta do brinde
const OFERTA_FAV_OBS = 'OFERTA 10% OFF';
const ofertaPreco10 = (preco) => Math.round(emCentavos(preco) * 0.9) / 100;
const OFERTA_TABACO = /cigarr|tabac|palheiro|isqueiro|narguil|ess[eê]ncia/i;
const OFERTA_COMIDA = /lanche|burg|h[aá]mb|\bx[ -]|por[cç][aãõ]|pastel|pizza|hot ?dog|cachorro|batata|espet|salgad|sandu/i;
const OFERTA_BEBIDA = /bebida|drink|cerveja|chopp|refri|coca|guaran|fanta|sprite|suco|[aá]gua|energ[eé]tic|cop[aã]o|\bdose|whisk|vodka|\bgin\b|skol|brahma|heineken|amstel|lat[aã]o|long ?neck/i;

// A categoria manda; o nome só decide quando a categoria não diz nada
function ofertaTipo(prod) {
    for (const texto of [prod.categoria || '', prod.nome || '']) {
        if (OFERTA_COMIDA.test(texto)) return 'COMIDA';
        if (OFERTA_BEBIDA.test(texto)) return 'BEBIDA';
    }
    return 'OUTRO';
}

// Só item BEM BARATO entra em sugestão de sacola e em oferta com desconto
const OFERTA_PRECO_MIN = 1;        // piso só para não pegar item zerado
const OFERTA_PRECO_MAX = 5;        // teto do item da oferta exclusiva (10% OFF)
const OFERTA_SUGESTAO_MAX = 5;     // teto do item sugerido para fechar a meta do brinde
const PRODUTO_LITRO = /(?<![\d.,])[1-9](?:[.,]\d)?\s?(?:l|lt|lts|litros?)\b/i;   // 1L, 1,5L, 2L, 2 litros...
const PRODUTO_CARO_DEMAIS = /pizza|combo|\bkit\b|rod[ií]zio|fam[ií]lia|gigante/i;
const ofertaBarato = (p, max) => Number(p.preco) <= max
    && !PRODUTO_LITRO.test(p.nome || '')
    && !PRODUTO_CARO_DEMAIS.test(`${p.nome || ''} ${p.categoria || ''}`);

// Produtos que podem ser adicionados com 1 toque (qtd NULL = sem controle de estoque)
async function ofertaCatalogo(idEstab) {
    const rows = await executeQuery(
        `SELECT pr.id_produto, pr.nome, pr.preco, pr.qtd, c.descricao AS categoria,
                (c.ativo IS NULL OR c.ativo <> 'N') AS categoria_ativa,
                EXISTS (SELECT 1 FROM produto_opcao o WHERE o.id_produto = pr.id_produto
                         AND o.ind_ativo = 'S' AND o.ind_obrigatorio = 'S') AS exige_opcao,
                (SELECT COUNT(*) FROM pedido_item pi
                   INNER JOIN pedido p ON p.id_pedido = pi.id_pedido
                  WHERE pi.id_produto = pr.id_produto AND p.status = 'F' AND pi.vl_unitario > 0) AS vendas
           FROM produto pr
           INNER JOIN produto_categoria c ON c.id_categoria = pr.id_categoria
          WHERE pr.id_estabelecimento = ?`, [idEstab]);

    return rows.map(r => ({
        ...r,
        preco: Number(r.preco),
        tipo: ofertaTipo(r),
        disponivel: Number(r.preco) > 0
            && (r.qtd === null || Number(r.qtd) > 0)
            && Number(r.categoria_ativa) === 1
            && !Number(r.exige_opcao)
            && !OFERTA_TABACO.test(`${r.nome} ${r.categoria || ''}`)
    }));
}

// Favoritos: primeiro pelos 8 últimos dígitos do telefone; sem histórico, pelo nome
async function ofertaHistorico(idEstab, telefone, nome) {
    const buscar = (filtro, valor) => executeQuery(
        `SELECT pi.id_produto, COUNT(*) AS vezes
           FROM pedido_item pi
           INNER JOIN pedido p ON p.id_pedido = pi.id_pedido
          WHERE p.id_estabelecimento = ? AND p.status = 'F' AND pi.vl_unitario > 0 AND ${filtro}
          GROUP BY pi.id_produto`, [idEstab, valor]);

    const digitos = String(telefone || '').replace(/\D/g, '');
    let linhas = digitos.length >= 8 ? await buscar(SQL_FONE8, digitos.slice(-8)) : [];

    const nomeLimpo = String(nome || '').trim().toLowerCase();
    if (!linhas.length && nomeLimpo.length >= 3) {
        linhas = await buscar('TRIM(LOWER(p.nome_cliente)) = ?', nomeLimpo);
    }
    return new Map(linhas.map(l => [Number(l.id_produto), Number(l.vezes)]));
}

// Tipo com maior valor na sacola (empate = nenhum domina)
function ofertaTipoDominante(itens, catalogo) {
    const soma = { COMIDA: 0, BEBIDA: 0 };
    for (const i of itens) {
        const prod = catalogo.find(c => c.id_produto === Number(i.id_produto));
        if (prod && prod.tipo in soma) soma[prod.tipo] += prod.preco * (Number(i.qtd) || 1);
    }
    if (soma.COMIDA === soma.BEBIDA) return null;
    return soma.COMIDA > soma.BEBIDA ? 'COMIDA' : 'BEBIDA';
}

app.post('/pedidos/oferta-sacola', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const { id_estabelecimento, telefone, nome_cliente, itens_carrinho, brinde_token } = req.body;
        const idEstab = Number(id_estabelecimento);
        const subtotal = emCentavos(req.body.subtotal) / 100;
        if (!idEstab || !Array.isArray(itens_carrinho) || !itens_carrinho.length || !(subtotal > 0)) {
            return res.json({ tipo_oferta: null });
        }

        // Brinde ativo deste cliente (se houver) define a meta do Cenário A
        let brinde = null;
        if (brinde_token && telefone) {
            const { b } = await brindeConsultar(brinde_token, telefone);
            if (b && b.id_estabelecimento === idEstab) brinde = b;
        }

        const minimoBrinde = brinde ? Number(brinde.valor_minimo) : 0;
        const liberaBrinde = minimoBrinde > 0 && emCentavos(subtotal) < emCentavos(minimoBrinde);
        const meta = liberaBrinde ? minimoBrinde : null;

        const jaTemOferta = itens_carrinho.some(i => i.oferta === OFERTA_TAG || i.oferta === OFERTA_FAV_TAG);
        if (meta === null) {
            if (jaTemOferta) return res.json({ tipo_oferta: null });
            const ticket = await ticketMedioCliente(idEstab, telefone);
            if (emCentavos(subtotal) < ofertaMinimoCentavos(ticket)) return res.json({ tipo_oferta: null });
        }

        const catalogo = await ofertaCatalogo(idEstab);
        const historico = await ofertaHistorico(idEstab, telefone, nome_cliente);
        const naSacola = new Set(itens_carrinho.map(i => Number(i.id_produto)));
        const livres = catalogo.filter(p => p.disponivel && !naSacola.has(p.id_produto));
        const vezes = (p) => historico.get(p.id_produto) || 0;
        const doHistorico = (lista) => lista.filter(p => vezes(p) > 0);

        let escolhido;
        if (meta !== null) {
            const falta = (emCentavos(meta) - emCentavos(subtotal)) / 100;
            const porGosto = (a, b) => vezes(b) - vezes(a) || a.preco - b.preco || b.vendas - a.vendas;
            // 1º os que fecham a meta sozinhos (sem passar muito dela); depois os que mais aproximam
            const fecham = livres.filter(p => ofertaBarato(p, OFERTA_SUGESTAO_MAX) && p.preco >= falta).sort(porGosto);
            const aproximam = livres.filter(p => ofertaBarato(p, OFERTA_SUGESTAO_MAX) && p.preco < falta && p.tipo !== 'OUTRO')
                .sort((a, b) => vezes(b) - vezes(a) || b.preco - a.preco || b.vendas - a.vendas);
            // 10% OFF em UM favorito (histórico pelo telefone), só se ainda fechar a meta com desconto
            const meus = await ofertaHistorico(idEstab, telefone, '');
            const favorito = jaTemOferta ? null : livres
                .filter(p => meus.has(p.id_produto) && ofertaPreco10(p.preco) >= falta
                    && ofertaBarato(p, OFERTA_SUGESTAO_MAX))
                .sort((a, b) => meus.get(b.id_produto) - meus.get(a.id_produto) || a.preco - b.preco)[0];
            const lista = favorito
                ? [favorito, ...[...fecham, ...aproximam].filter(p => p.id_produto !== favorito.id_produto)]
                : [...fecham, ...aproximam];
            const sugestoes = lista.slice(0, 3).map(p => {
                const comDesconto = p === favorito;
                const precoFinal = comDesconto ? ofertaPreco10(p.preco) : p.preco;
                return {
                    id_produto: p.id_produto,
                    nome: p.nome,
                    preco: p.preco,
                    preco_final: precoFinal,
                    oferta: comDesconto ? OFERTA_FAV_TAG : null,
                    fecha: precoFinal >= falta
                };
            });
            if (!sugestoes.length) return res.json({ tipo_oferta: null });
            return res.json({
                tipo_oferta: 'COMPLETAR_TICKET',
                falta_valor: falta,
                meta,
                libera_brinde: liberaBrinde,
                sugestoes
            });
        }

        const dominante = ofertaTipoDominante(itens_carrinho, catalogo);
        const outroTipo = livres.filter(p => p.tipo !== dominante);

        escolhido = doHistorico(outroTipo.filter(p => p.preco >= OFERTA_PRECO_MIN && ofertaBarato(p, OFERTA_PRECO_MAX)))
            .sort((a, b) => vezes(b) - vezes(a) || b.preco - a.preco)[0];
        if (!escolhido) {
            escolhido = outroTipo
                .filter(p => p.tipo !== 'OUTRO' && p.preco >= OFERTA_PRECO_MIN && ofertaBarato(p, OFERTA_PRECO_MAX))
                .sort((a, b) => b.vendas - a.vendas || b.preco - a.preco)[0];
        }
        if (!escolhido) return res.json({ tipo_oferta: null });

        return res.json({
            tipo_oferta: OFERTA_TAG,
            id_produto: escolhido.id_produto,
            nome: escolhido.nome,
            preco_original: escolhido.preco,
            preco_final: ofertaPreco10(escolhido.preco)
        });
    } catch (e) {
        console.error('[Oferta] Falha ao montar a oferta:', e.message);
        return res.json({ tipo_oferta: null }); // oferta nunca pode travar o checkout
    }
});

// Conferência de preços usada pelo /pix/gerar e pelo /pedidos/publico. Devolve a mensagem de erro ou null.
async function conferirPrecosItens(slug, itens, telefone, exigirMeta = true) {
    const msgPreco = 'Os preços do cardápio mudaram. Esvazie a sacola e adicione os itens novamente.';
    const msgOferta = 'A oferta com desconto não é mais válida. Remova o item promocional e tente de novo.';

    const est = await executeQuery(
        'SELECT id_estabelecimento FROM estabelecimento WHERE LOWER(TRIM(slug)) = ? LIMIT 1', [normalizarSlug(slug)]);
    if (!est.length) return 'Estabelecimento não encontrado.';

    const ids = [...new Set(itens.map(i => Number(i.id_produto)))];
    const precos = await executeQuery(
        'SELECT id_produto, preco FROM produto WHERE id_estabelecimento = ? AND id_produto IN (?)',
        [est[0].id_estabelecimento, ids]);
    const mapa = new Map(precos.map(r => [Number(r.id_produto), Number(r.preco)]));

    const promo = [];
    let baseCents = 0; // subtotal SEM o item promocional
    for (const i of itens) {
        const id = Number(i.id_produto);
        const unit = Number(i.vl_unitario);
        const qtd = Number(i.qtd);
        if (!mapa.has(id) || !(unit > 0) || !(qtd > 0) || !(Math.abs(unit * qtd - Number(i.vl_total)) <= 0.02)) return msgPreco;
        if (i.oferta === OFERTA_TAG || i.oferta === OFERTA_FAV_TAG) {
            promo.push(i);
            continue;
        }
        if (unit < mapa.get(id) - 0.009) return msgPreco;
        baseCents += emCentavos(i.vl_total);
    }
    if (!promo.length) return null;

    if (promo.length > 1 || Number(promo[0].qtd) !== 1 || !(baseCents > 0)) return msgOferta;

    // Trava geral: nunca mais de 10% de desconto sobre o preço do banco
    if (emCentavos(promo[0].vl_unitario) < emCentavos(ofertaPreco10(mapa.get(Number(promo[0].id_produto))))) return msgOferta;

    // 10% no favorito: exige brinde aberto deste telefone, meta atingida já com desconto e item no histórico
    if (promo[0].oferta === OFERTA_FAV_TAG) {
        const idEstab = est[0].id_estabelecimento;
        const fone = waNormalizarTelefone(telefone);
        if (!waTelefoneValido(fone)) return msgOferta;
        await brindeTabela;
        const abertos = await executeQuery(
            `SELECT valor_minimo FROM promo_brinde
              WHERE id_estabelecimento = ? AND telefone IN (?) AND id_pedido IS NULL
                AND expira_em > NOW() - INTERVAL 120 SECOND AND valor_minimo > 0`,
            [idEstab, waVariantesBR(fone)]);
        const totalCents = baseCents + emCentavos(promo[0].vl_total);
        if (!abertos.some(b => totalCents >= emCentavos(b.valor_minimo))) return msgOferta;
        const meus = await ofertaHistorico(idEstab, telefone, '');
        const fav = (await ofertaCatalogo(idEstab)).find(p => p.id_produto === Number(promo[0].id_produto));
        if (!fav || !fav.disponivel || !meus.has(fav.id_produto) || !ofertaBarato(fav, OFERTA_SUGESTAO_MAX)) return msgOferta;
        if (emCentavos(promo[0].vl_unitario) !== emCentavos(ofertaPreco10(fav.preco))) return msgOferta;
        promo[0].observacao = OFERTA_FAV_OBS;
        return null;
    }

    if (exigirMeta) {
        const metaMinima = await ticketMedioCliente(est[0].id_estabelecimento, telefone);
        if (baseCents < ofertaMinimoCentavos(metaMinima)) return msgOferta;
    }
    const prod = (await ofertaCatalogo(est[0].id_estabelecimento))
        .find(p => p.id_produto === Number(promo[0].id_produto));
    if (!prod || !prod.disponivel || prod.preco < OFERTA_PRECO_MIN || !ofertaBarato(prod, OFERTA_PRECO_MAX)) return msgOferta;
    if (emCentavos(promo[0].vl_unitario) !== emCentavos(ofertaPreco10(prod.preco))) return msgOferta;

    promo[0].observacao = OFERTA_OBS; // sai identificado na comanda
    return null;
}

app.post('/pedidos/publico', async (req, res) => {
    const p = req.body;

    // 🛑 Trava de segurança: Bloqueia carrinhos vazios, sem itens ou com valor zero
    if (!p.itens || p.itens.length === 0 || !p.vl_total || Number(p.vl_total) <= 0) {
        return res.status(400).json({ error: 'Pedido inválido: O carrinho está vazio ou o valor total é zero.' });
    }

    // 🛑 Nenhum item pode ter preço/quantidade/total zerado (bug do botão "Validando" no celular)
    const itemInvalido = p.itens.find(i =>
        !(Number(i.vl_unitario) > 0) || !(Number(i.qtd) > 0) || !(Number(i.vl_total) > 0)
    );
    if (itemInvalido) {
        return res.status(400).json({ error: 'Pedido inválido: há item com valor zerado. Remova-o da sacola e adicione novamente.' });
    }

    if (!normalizarSlug(p.slug)) {
        return res.status(400).json({ error: 'Slug do estabelecimento é obrigatório' });
    }
    p.slug = normalizarSlug(p.slug);

    if (!p.nome_cliente) {
        return res.status(400).json({ error: 'Nome do cliente é obrigatório' });
    }

    // 🛑 Totais precisam fechar (vl_total = soma dos itens + frete)
    const somaItens = round2(p.itens.reduce((acc, i) => acc + Number(i.vl_total || 0), 0));
    if (Math.abs(somaItens - round2(Number(p.vl_subtotal || 0))) > 0.01 ||
        Math.abs(round2(Number(p.vl_subtotal || 0) + Number(p.vl_entrega || 0)) - round2(Number(p.vl_total))) > 0.01) {
        return res.status(400).json({ error: 'Pedido inválido: os valores não conferem. Atualize a página e tente de novo.' });
    }

    // 🛑 Antifraude da entrega: frete recalculado no servidor + cidade digitada x local do pino
    if (pedidoEhEntrega(p)) {
        if (p.pino_confirmado === false || p.pino_confirmado === 0 || p.pino_confirmado === "false") {
            return res.status(400).json({ error: "Confira o endereço de entrega ou toque em \"Buscar minha localização\" antes de finalizar o pedido." });
        }

        try {
            const v = await validarEntregaPublica(p.slug, p);
            p.vl_entrega = v.frete;   // valor do servidor manda
            p.rota = v.rota;          // link do pino validado vai para a comanda
        } catch (e) {
            return res.status(e.status || 500).json({ error: e.message });
        }
    } else {
        p.vl_entrega = 0;
    }





    // Preço conferido no banco (inclui a regra do item com 10% OFF)
    try {
        const erroPreco = await conferirPrecosItens(p.slug, p.itens, p.fone_cliente);
        if (erroPreco) return res.status(400).json({ error: erroPreco });
    } catch (e) {
        console.error('[Pedido] Falha ao conferir preços:', e.message);
        return res.status(500).json({ error: 'Não foi possível conferir o pedido. Tente novamente.' });
    }

    const chave = p.idempotency_key ? `${p.slug}:${p.idempotency_key}` : null;

    // Já existe (ou está sendo criado) um pedido com essa chave? Devolve o mesmo.
    if (chave && pedidosPublicosRecentes.has(chave)) {
        try {
            const idExistente = await pedidosPublicosRecentes.get(chave);
            console.log(`♻️ Pedido duplicado ignorado (chave ${p.idempotency_key}) -> devolvendo #${idExistente}`);
            return res.status(200).json({
                id_pedido: idExistente,
                message: 'Pedido já registrado.',
                duplicado: true
            });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    }

    const criarPedido = (async () => {
        // 1. Busca o id_estabelecimento pelo slug
        const estabelecimento = await new Promise((resolve, reject) => {
            db.query(
                'SELECT id_estabelecimento FROM estabelecimento WHERE LOWER(TRIM(slug)) = ?',
                [normalizarSlug(p.slug)],
                (err, result) => {
                    if (err) return reject(err);
                    if (result.length === 0) return reject(new Error('Estabelecimento não encontrado para o slug: ' + p.slug));
                    resolve(result[0]);
                }
            );
        });

        const id_estabelecimento = estabelecimento.id_estabelecimento;

        // 2. Data/hora
        const agora = new Date();
        agora.setHours(agora.getHours() - 3);
        const dtPedidoBrasilia = agora.toISOString().slice(0, 19).replace('T', ' ');

        // Este endpoint É o Cardápio Digital: se o front não mandou session_id, gera um marcador
        // para o pedido ser sempre reconhecido como cardápio (ledger de repasse depende disso).
        const session_id = String(p.session_id || '').trim() || `cd-${crypto.randomUUID()}`;
        // Comissão da plataforma: sempre gravada, qualquer forma de pagamento (Pix online, dinheiro, cartão).
        const vl_comissao = calcularTaxaPlataforma(p.vl_total);
        const mp_payment_id = p.mp_payment_id ? String(p.mp_payment_id) : null;

        // 3. INSERT do Pedido (agora grava mp_payment_id, necessário pro estorno do Pix)
        const result = await new Promise((resolve, reject) => {
            db.query(
                `INSERT INTO pedido 
                (id_usuario, id_estabelecimento, nome_cliente, vl_subtotal, vl_entrega, 
                 forma_pagamento, vl_total, status, dt_pedido, endereco_entrega, 
                 rota, observacao, local_consumo, dinheiro, troco, session_id,
                 mp_payment_id, mp_status, fone_cliente, mp_qr_code, vl_comissao)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    null,
                    id_estabelecimento,
                    p.nome_cliente,
                    p.vl_subtotal || 0,
                    p.vl_entrega || 0,
                    p.forma_pagamento || 'A combinar',
                    p.vl_total || 0,
                    mp_payment_id ? 'W' : 'A', // Pix só vira 'A' quando o pagamento for aprovado
                    dtPedidoBrasilia,
                    p.endereco_entrega || null,
                    p.rota || null,
                    p.observacao || null,
                    p.local_consumo || 'DELIVERY',
                    p.dinheiro || 0,
                    p.troco || 0,
                    session_id,
                    mp_payment_id,
                    mp_payment_id ? 'pending' : null,
                    p.fone_cliente ? String(p.fone_cliente).slice(0, 25) : null,
                    (mp_payment_id && p.mp_qr_code) ? String(p.mp_qr_code) : null, // copia-e-cola do Pix
                    vl_comissao
                ],
                (err, res) => err ? reject(err) : resolve(res)
            );
        });

        const idPedido = result.insertId;

        // Entrega: vincula o motoboy (payload ou primeiro online) para o repasse automático
        await vincularMotoboyAoPedido(idPedido, id_estabelecimento, p.vl_entrega, p.local_consumo || 'DELIVERY', p.id_motorista);

        // 4. Itens
        if (p.itens && p.itens.length > 0) {
            const itens = p.itens.map(i => [
                idPedido,
                i.id_produto,
                i.qtd,
                i.vl_unitario,
                i.vl_total,
                i.observacao || null
            ]);

            await new Promise((resolve, reject) => {
                db.query(
                    'INSERT INTO pedido_item (id_pedido, id_produto, qtd, vl_unitario, vl_total, observacao) VALUES ?',
                    [itens],
                    (err) => err ? reject(err) : resolve()
                );
            });
        }

        // Brinde: falha aqui nunca derruba o pedido
        await brindeAplicar(p.brinde_token, idPedido, id_estabelecimento, p.fone_cliente, p.vl_subtotal)
            .catch(e => console.error('[Brinde] Falha ao aplicar:', e.message));

        // Endereço salvo do cliente: em segundo plano, nunca atrasa nem derruba o pedido
        if (pedidoEhEntrega(p) && p.pino_confirmado === true) {
            salvarEnderecoCliente({
                idEstabelecimento: id_estabelecimento,
                telefone: p.fone_cliente,
                latitude: p.lat_entrega,
                longitude: p.lng_entrega,
                // front antigo em cache não manda endereco_dados: interpreta o texto
                dados: p.endereco_dados || endInterpretarTexto(p.endereco_entrega)
            }).catch(e => console.error('[Endereços] Falha ao salvar:', e.message));
        }

        return idPedido;
    })();

    // Registra ANTES de aguardar: uma 2ª requisição simultânea já cai no cache acima
    if (chave) {
        pedidosPublicosRecentes.set(chave, criarPedido);
        setTimeout(() => pedidosPublicosRecentes.delete(chave), TTL_IDEMPOTENCIA_MS);
    }

    try {
        const idPedido = await criarPedido;
        return res.status(201).json({
            id_pedido: idPedido,
            message: 'Pedido realizado com sucesso!'
        });
    } catch (e) {
        if (chave) pedidosPublicosRecentes.delete(chave); // falhou: libera nova tentativa
        console.error('Erro no /pedidos/publico:', e);
        return res.status(500).json({ error: e.message });
    }
});


const atualizarStatusPedido = async (req, res) => {
    const { id_pedido } = req.params;
    let { status } = req.body;
    const id_estabelecimento = req.id_estabelecimento;

    if (!status) {
        return res.status(400).json({ error: "O campo status é obrigatório." });
    }

    status = String(status).toUpperCase();

    // Opcional (só no fechamento): total que o aparelho está vendo na tela. Sem o campo, nada muda.
    let totalEsperado = null;
    const esperado = req.body.vl_total_esperado;
    if (status === 'F' && esperado !== undefined && esperado !== null && esperado !== '') {
        totalEsperado = Number(esperado);
        if (!Number.isFinite(totalEsperado)) {
            return res.status(400).json({ error: "vl_total_esperado inválido." });
        }
    }

    try {
        // 0. Busca o pedido ATUAL + o token do Mercado Pago da loja dona dele
        const pedidoArr = await executeQuery(
            `SELECT p.status, p.mp_payment_id, p.forma_pagamento, p.vl_total, e.mp_access_token
               FROM pedido p
               INNER JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
              WHERE p.id_pedido = ? AND p.id_estabelecimento = ?`,
            [id_pedido, id_estabelecimento]
        );

        if (pedidoArr.length === 0) {
            return res.status(404).json({ error: "Pedido não encontrado." });
        }

        const pedido = pedidoArr[0];
        const statusAnterior = pedido.status;

        // Requisição repetida (clique duplo no Delphi): não refaz estorno nem baixa de estoque
        if (statusAnterior === status) {
            console.log(`ℹ️ Pedido ${id_pedido} já estava com status ${status} — ignorando repetição.`);
            return res.json({ sucesso: true, message: "Status já estava atualizado." });
        }

        // Pedido cancelado (ex.: pelo cliente antes de o atendente aceitar) não volta a andar
        if (statusAnterior === 'C' && status !== 'C') {
            return res.status(409).json({ error: "Pedido cancelado. Não é possível alterar o status." });
        }

        // Pedido já finalizado não pode ser cancelado (estoque já baixado e repasse do motoboy já registrado)
        if (status === 'C' && statusAnterior === 'F') {
            return res.status(409).json({ error: "Pedido já finalizado não pode ser cancelado." });
        }

        // 1. CANCELADO: devolve o dinheiro do Pix (se pago) ou cancela a cobrança (se pendente).
        //    Se o estorno falhar, lança erro e o pedido NÃO é marcado como cancelado.
        let mpStatusNovo = null;
        if (status === 'C') {
            mpStatusNovo = await estornarPixDoPedido(pedido, id_pedido);
        }

        // 2. Atualiza o status no banco (nunca sobrescreve um pedido que acabou de ser cancelado)
        // Na finalização também exige status <> 'F': se balcão e motoboy finalizarem juntos,
        // só um passa e o estoque/ledger/WhatsApp não rodam em dobro.
        const travaCancelado = status === 'C' ? ''
            : " AND status <> 'C'" + (status === 'F' ? " AND COALESCE(status, '') <> 'F'" : '');
        // Conferência do total dentro do próprio UPDATE: item lançado no meio do caminho não passa
        const travaTotal = totalEsperado === null ? '' : " AND ROUND(COALESCE(vl_total, 0) * 100) = ?";
        const paramsTotal = totalEsperado === null ? [] : [emCentavos(totalEsperado)];
        let upd;
        if (mpStatusNovo) {
            upd = await executeQuery(
                "UPDATE pedido SET status = ?, mp_status = ? WHERE id_pedido = ? AND id_estabelecimento = ?" + travaCancelado,
                [status, mpStatusNovo, id_pedido, id_estabelecimento]
            );
        } else {
            upd = await executeQuery(
                "UPDATE pedido SET status = ? WHERE id_pedido = ? AND id_estabelecimento = ?" + travaCancelado + travaTotal,
                [status, id_pedido, id_estabelecimento, ...paramsTotal]
            );
        }
        if (upd.affectedRows === 0) {
            if (status === 'F') {
                const atual = await executeQuery(
                    "SELECT status, vl_total FROM pedido WHERE id_pedido = ? AND id_estabelecimento = ?",
                    [id_pedido, id_estabelecimento]
                );
                if (atual[0] && atual[0].status === 'F') {
                    return res.json({ sucesso: true, message: "Status já estava atualizado." });
                }
                if (totalEsperado !== null && atual[0] && atual[0].status !== 'C'
                    && emCentavos(atual[0].vl_total) !== emCentavos(totalEsperado)) {
                    return res.status(409).json({
                        erro: "Mesa atualizada por outro aparelho",
                        vl_total_atual: Number(atual[0].vl_total) || 0
                    });
                }
            }
            return res.status(409).json({ error: "Pedido cancelado. Não é possível alterar o status." });
        }

        // 2b. Ledger de repasse (falha aqui nunca derruba a atualização do pedido)
        let repasse = null;
        if (status === 'C') {
            try {
                if (pedido.mp_payment_id && mpStatusNovo) {
                    await liberarCompensacoes({ mpPaymentId: String(pedido.mp_payment_id) });
                }
                await cancelarDebitoRepasse(id_pedido);
            } catch (ledgerErr) {
                console.error(`[Ledger] Erro ao reverter repasse do pedido ${id_pedido}:`, ledgerErr.message);
            }

            // Limpa resquícios do pedido cancelado (mantém o registro no histórico)
            try {
                await executeQuery(
                    "UPDATE notificacoes SET status = 'C' WHERE id_pedido = ? AND id_estabelecimento = ? AND status = 'A'",
                    [id_pedido, id_estabelecimento]
                );
            } catch (notifErr) {
                console.error(`[Cancelamento] Erro ao cancelar notificação do pedido ${id_pedido}:`, notifErr.message);
            }
            try {
                await executeQuery(
                    "UPDATE promo_brinde SET id_pedido = NULL, usado_em = NULL WHERE id_pedido = ? AND id_estabelecimento = ?",
                    [id_pedido, id_estabelecimento]
                );
            } catch (brindeErr) {
                console.error(`[Cancelamento] Erro ao liberar brinde do pedido ${id_pedido}:`, brindeErr.message);
            }
        } else if (status === 'F' && statusAnterior !== 'F') {
            try {
                repasse = await registrarDebitoRepasse(id_pedido, id_estabelecimento);
            } catch (ledgerErr) {
                console.error(`[Ledger] Erro ao registrar repasse do pedido ${id_pedido}:`, ledgerErr.message);
            }
        }

        // 3. Finalizado ('F') e ainda NÃO estava finalizado: dá baixa no estoque
        if (status === 'F' && statusAnterior !== 'F') {
            try {
                const sqlItens = `
                    SELECT pi.id_produto, pi.qtd AS qtd_item, p.unidade_medida
                    FROM pedido_item pi
                    INNER JOIN pedido pe ON pe.id_pedido = pi.id_pedido
                    INNER JOIN produto p ON p.id_produto = pi.id_produto
                    WHERE pi.id_pedido = ? AND pe.id_estabelecimento = ?
                `;
                const itens = await executeQuery(sqlItens, [id_pedido, id_estabelecimento]);

                for (const item of itens) {
                    await executeQuery(
                        `UPDATE produto SET qtd = GREATEST(0, COALESCE(qtd, 0) - ?) WHERE id_produto = ? AND id_estabelecimento = ? AND qtd IS NOT NULL`,
                        [item.qtd_item, item.id_produto, id_estabelecimento]
                    );
                }

                const sqlInsumos = `
                    SELECT i.id_produto, i.id_insumo, i.qtd_consumida, pi.qtd AS qtd_item
                    FROM pedido_item pi
                    INNER JOIN produto_ficha_tecnica i ON i.id_produto = pi.id_produto
                    INNER JOIN pedido pe ON pe.id_pedido = pi.id_pedido
                    WHERE pi.id_pedido = ? AND pe.id_estabelecimento = ?
                `;
                const insumos = await executeQuery(sqlInsumos, [id_pedido, id_estabelecimento]);

                for (const insumo of insumos) {
                    const totalConsumido = insumo.qtd_item * insumo.qtd_consumida;
                    await executeQuery(
                        `UPDATE insumo SET qtd_atual = GREATEST(0, COALESCE(qtd_atual, 0) - ?) WHERE id_insumo = ? AND id_estabelecimento = ?`,
                        [totalConsumido, insumo.id_insumo, id_estabelecimento]
                    );
                }
            } catch (stockError) {
                console.error("[Baixa de estoque] ERRO ao dar baixa:", stockError.message);
            }
        }

        // Aviso automático no WhatsApp do cliente (P / E / F), em segundo plano
        waNotificarStatus(id_estabelecimento, id_pedido, status)
            .catch(e => console.error('[WhatsApp] Falha ao avisar status:', e.message));

        return res.json({ sucesso: true, message: "Status do pedido atualizado com sucesso!", repasse });

    } catch (error) {
        if (error.codigoHttp) {
            return res.status(error.codigoHttp).json({ error: error.message });
        }
        console.error("Erro ao atualizar status do pedido:", error);
        return res.status(500).json({ error: "Erro ao atualizar status do pedido." });
    }
};

// O Delphi usa PUT; POST mantido por compatibilidade. Mesmo handler nos dois.
// Confirmação manual de Pix recebido direto na conta da loja
app.post('/pedidos/:id/confirmar-pix-manual', token.ValidateJWT, async (req, res) => {
    const id = Number(req.params.id);
    const idEstab = req.id_estabelecimento;
    try {
        const buscar = async () => (await executeQuery(
            `SELECT p.*, e.mp_access_token FROM pedido p
              INNER JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
              WHERE p.id_pedido = ? AND p.id_estabelecimento = ?`, [id, idEstab]))[0];

        let ped = await buscar();
        if (!ped) return res.status(404).json({ error: 'Pedido não encontrado.' });
        if (ped.status === 'C') return res.status(409).json({ error: 'Pedido cancelado.' });

        if (ped.mp_status !== 'manual') {
            if (ped.mp_status !== 'pending') return res.status(409).json({ error: 'Pedido não está com Pix pendente.' });

            if (ped.mp_payment_id) {
                const r = await cancelarPixPendenteNoMP(ped, id);
                if (r === 'approved') {
                    await confirmarPixEGerarNotificacao(String(ped.mp_payment_id));
                    return res.status(409).json({ error: 'Este Pix já foi pago pelo Mercado Pago. Atualize a lista.' });
                }
                if (r !== 'cancelled') return res.status(502).json({ error: 'Não foi possível cancelar a cobrança Pix. Tente novamente.' });
            }

            const upd = await executeQuery(
                `UPDATE pedido SET mp_status = 'manual', forma_pagamento = 'PIX (Loja)', vl_falta = 0,
                        status = CASE WHEN status = 'W' THEN 'A' ELSE status END
                  WHERE id_pedido = ? AND id_estabelecimento = ? AND mp_status = 'pending' AND status <> 'C'`,
                [id, idEstab]);
            if (!upd.affectedRows) return res.status(409).json({ error: 'O pedido mudou. Atualize a lista.' });

            // devolve saldo devedor antigo que estava reservado nesse Pix
            if (ped.mp_payment_id) {
                await liberarCompensacoes({ mpPaymentId: String(ped.mp_payment_id) })
                    .catch(e => console.error('[Pix manual] compensação:', e.message));
            }
            ped = await buscar();
        }

        // mesma notificação que o Pix aprovado gera para o cardápio digital
        const origemPdv = (String(ped.session_id || '').startsWith('wa-') || !ehPedidoCardapioDigital(ped.session_id))
            && ped.id_usuario != null;
        if (!origemPdv) {
            const existe = await executeQuery(
                "SELECT id_notificacao FROM notificacoes WHERE id_pedido = ? AND tipo = 'CARDAPIO_DIGITAL' LIMIT 1", [id]);
            if (!existe.length) {
                const msg = await montarMensagemNotificacaoPedido(db, ped);
                await executeQuery(
                    `INSERT INTO notificacoes (id_usuario, mensagem, status, dt_criacao, id_estabelecimento, tipo, id_produto, id_pedido)
                     VALUES (0, ?, 'A', NOW(), ?, 'CARDAPIO_DIGITAL', NULL, ?)`, [msg, idEstab, id]);
            }
        }

        const repasse = await registrarDebitoRepasse(id, idEstab, { ignorarStatus: true });
        return res.json({ sucesso: true, repasse });
    } catch (e) {
        console.error('[Pix manual]', e.message);
        return res.status(500).json({ error: 'Erro ao confirmar o Pix.' });
    }
});

app.post('/pedidos/status/:id_pedido', token.ValidateJWT, atualizarStatusPedido);

app.put('/pedidos/status/:id_pedido', token.ValidateJWT, atualizarStatusPedido);


app.put('/produtos/ficha/:id_ficha', token.ValidateJWT, async (req, res) => {
    const { id_ficha } = req.params;
    const id_estabelecimento = req.id_estabelecimento;
    const { qtd_consumida } = req.body;

    const qtd = parseFloat(qtd_consumida);

    if (
        qtd_consumida == null ||
        isNaN(qtd) ||
        qtd <= 0
    ) {
        return res.status(400).json({
            erro: "Informe uma quantidade consumida válida (maior que zero)"
        });
    }

    try {
        /*
         * Primeiro descobrimos qual produto pertence
         * a esta ficha.
         */
        const ficha = await executeQuery(
            `
            SELECT T.id_produto
            FROM produto_ficha_tecnica T
            INNER JOIN produto P
                ON P.id_produto = T.id_produto
            WHERE T.id_ficha = ?
              AND P.id_estabelecimento = ?
            `,
            [
                id_ficha,
                id_estabelecimento
            ]
        );

        if (ficha.length === 0) {
            return res.status(404).json({
                erro: "Ficha técnica não encontrada"
            });
        }

        const id_produto = ficha[0].id_produto;

        /*
         * Atualiza a quantidade consumida.
         */
        const result = await executeQuery(
            `
            UPDATE produto_ficha_tecnica T
            INNER JOIN produto P
                ON P.id_produto = T.id_produto
            SET T.qtd_consumida = ?
            WHERE T.id_ficha = ?
              AND P.id_estabelecimento = ?
            `,
            [
                Number(qtd.toFixed(3)),
                id_ficha,
                id_estabelecimento
            ]
        );

        if (result.affectedRows === 0) {
            return res.status(403).json({
                erro: "Item não encontrado ou permissão negada"
            });
        }

        /*
         * Recalcula o estoque do produto.
         */
        const estoqueReal =
            await recalcularEstoqueProduto(
                id_produto,
                id_estabelecimento
            );

        return res.json({
            sucesso: true,
            estoque_calculado: estoqueReal,
            mensagem: "Quantidade atualizada com sucesso!"
        });

    } catch (err) {
        console.error(
            "❌ Erro ao atualizar ficha:",
            err
        );

        return res.status(500).json({
            erro: "Erro ao atualizar ficha técnica"
        });
    }
});

// --- NOVAS ROTAS DE INSUMOS ---

// Atualizar um Insumo existente (quantidade, preço, etc.)
app.put('/insumos/:id_insumo', token.ValidateJWT, (req, res) => {
  const { id_insumo } = req.params;
  const id_estabelecimento = req.id_estabelecimento;
  const { nome, unidade_medida, qtd_atual, qtd_minima, custo_unitario } = req.body;

  const UNIDADES_VALIDAS = ["UN", "KG", "G", "L", "ML"];
  const unidadeSegura = UNIDADES_VALIDAS.includes(unidade_medida) ? unidade_medida : "UN";

  const sql = `
    UPDATE insumo 
    SET nome = ?, unidade_medida = ?, qtd_atual = ?, qtd_minima = ?, custo_unitario = ?
    WHERE id_insumo = ? AND id_estabelecimento = ?
  `;

  db.query(sql, [nome, unidadeSegura, Math.max(0, Number(qtd_atual) || 0), qtd_minima, custo_unitario, id_insumo, id_estabelecimento], (err, result) => {
    if (err) {
      console.error("Erro ao atualizar insumo:", err);
      return res.status(500).json({ erro: "Erro ao atualizar insumo" });
    }
    if (result.affectedRows === 0) {
      return res.status(403).json({ erro: "Insumo não encontrado ou permissão negada" });
    }
    res.json({ sucesso: true, mensagem: "Insumo atualizado com sucesso!" });
  });
});

// Deletar um Insumo
app.delete('/insumos/:id_insumo', token.ValidateJWT, (req, res) => {
  const { id_insumo } = req.params;
  const id_estabelecimento = req.id_estabelecimento;

  const sql = "DELETE FROM insumo WHERE id_insumo = ? AND id_estabelecimento = ?";

  db.query(sql, [id_insumo, id_estabelecimento], (err, result) => {
    if (err) {
      console.error("Erro ao deletar insumo:", err);
      return res.status(500).json({ erro: "Erro ao deletar insumo. Verifique se ele está vinculado a algum produto." });
    }
    if (result.affectedRows === 0) {
      return res.status(403).json({ erro: "Insumo não encontrado ou permissão negada" });
    }
    res.json({ sucesso: true, mensagem: "Insumo removido com sucesso!" });
  });
});

// ===================================================================================
// HORÁRIOS POR DIA DA SEMANA (tabela estabelecimento_horario; dia_semana: 0=Domingo ... 6=Sábado)
// Cada dia tem um turno (horario_abertura -> horario_fechamento) ou fechado = 1.
// Se fechamento <= abertura o turno cruza a meia-noite (ex.: 18:30 -> 00:00 ou 18:30 -> 01:00)
// e continua valendo na madrugada do dia seguinte.
// Dias sem registro na tabela usam o horário fixo de estabelecimento (fallback).
// ===================================================================================
function horaParaSegundos(t) {
    const n = normalizarHora(t);
    if (!n) return null;
    const [h, m, sg] = n.split(':').map(Number);
    if (h > 23 || m > 59 || sg > 59) return null;
    return h * 3600 + m * 60 + sg;
}

function ehFechado(v) {
    if (Buffer.isBuffer(v)) return v.length > 0 && v[0] === 1;
    if (typeof v === 'string' && v.trim().toLowerCase() === 'true') return true;
    return v === true || Number(v) === 1;
}

// Devolve sempre 7 posições (índice = dia_semana): { dia_semana, horario_abertura, horario_fechamento, fechado }
async function carregarHorariosSemana(idEstabelecimento, horarioAberturaFixo, horarioFechamentoFixo) {
    let linhas = [];
    try {
        linhas = await executeQuery(
            `SELECT dia_semana, horario_abertura, horario_fechamento, fechado
               FROM estabelecimento_horario
              WHERE id_estabelecimento = ?
              ORDER BY dia_semana`,
            [idEstabelecimento]
        );
    } catch (e) {
        console.warn(`[Horarios] estab ${idEstabelecimento}: falha ao ler estabelecimento_horario, usando horário fixo (${e.message})`);
        linhas = [];
    }

    const porDia = new Map();
    for (const l of linhas) {
        const d = Number(l.dia_semana);
        if (Number.isInteger(d) && d >= 0 && d <= 6) porDia.set(d, l);
    }

    const semana = [];
    for (let d = 0; d < 7; d++) {
        const l = porDia.get(d) || { horario_abertura: horarioAberturaFixo, horario_fechamento: horarioFechamentoFixo, fechado: 0 };
        const abre = normalizarHora(l.horario_abertura);
        const fecha = normalizarHora(l.horario_fechamento);
        semana.push({
            dia_semana: d,
            horario_abertura: abre,
            horario_fechamento: fecha,
            fechado: (ehFechado(l.fechado) || !abre || !fecha) ? 1 : 0
        });
    }
    return semana;
}

function dadosTurno(dia) {
    if (!dia || dia.fechado) return null;
    const abre = horaParaSegundos(dia.horario_abertura);
    const fecha = horaParaSegundos(dia.horario_fechamento);
    if (abre === null || fecha === null) return null;
    return { abre, fecha, cruza: fecha <= abre };
}

// agora = { diaSemana, hora } (resultado de agoraNoFuso). O horário de fechamento é exclusivo.
// Retorna { aberto, turno } onde turno = turno atual (se aberto) ou o próximo turno de um dia NÃO fechado
// ({ dia_semana, dias_ate_abrir (0=hoje, 1=amanhã...), abertura, fechamento }); turno = null se a semana toda está fechada.
function avaliarHorarioAgora(semana, agora) {
    const hoje = agora.diaSemana;
    const ontem = (hoje + 6) % 7;
    const seg = horaParaSegundos(agora.hora);
    const montar = (d, dias) => ({
        dia_semana: d,
        dias_ate_abrir: dias,
        abertura: semana[d].horario_abertura,
        fechamento: semana[d].horario_fechamento
    });

    // 1) Virada de madrugada: turno de ontem que cruza a meia-noite e ainda não fechou
    const tOntem = dadosTurno(semana[ontem]);
    if (tOntem && tOntem.cruza && seg < tOntem.fecha) {
        return { aberto: true, turno: montar(ontem, 0) };
    }

    // 2) Turno de hoje
    const tHoje = dadosTurno(semana[hoje]);
    if (tHoje) {
        if (seg >= tHoje.abre && (tHoje.cruza || seg < tHoje.fecha)) return { aberto: true, turno: montar(hoje, 0) };
        if (seg < tHoje.abre) return { aberto: false, turno: montar(hoje, 0) };
    }

    // 3) Próximo dia aberto (pula dias com fechado = 1)
    for (let i = 1; i <= 7; i++) {
        const d = (hoje + i) % 7;
        if (dadosTurno(semana[d])) return { aberto: false, turno: montar(d, i) };
    }
    return { aberto: false, turno: null };
}

app.get("/cardapio_digital/:id", function (request, response) {
    const slug = request.params.id;
    
    let sqlEstab = "SELECT id_estabelecimento, horario_abertura, horario_fechamento, fuso_horario_cidade, latitude, longitude, taxa_base, preco_km FROM estabelecimento WHERE slug = ?";
    
    db.query(sqlEstab, [slug], async function (err, estab) {
        if (err || estab.length === 0) return response.status(404).json({ error: "Estabelecimento não encontrado" });
        
        try {
            const { id_estabelecimento, horario_abertura, horario_fechamento, fuso_horario_cidade, latitude, longitude, taxa_base, preco_km } = estab[0];

            // Horários da semana (estabelecimento_horario, com fallback no horário fixo) no fuso da loja
            const horariosSemana = await carregarHorariosSemana(id_estabelecimento, horario_abertura, horario_fechamento);
            const agora = agoraNoFuso(fuso_horario_cidade);
            const avaliacao = avaliarHorarioAgora(horariosSemana, agora);
            const turno = avaliacao.turno;

            let ssql = `
                SELECT p.*, c.descricao AS categoria 
                FROM produto p
                INNER JOIN produto_categoria c ON c.id_categoria = p.id_categoria
                WHERE p.id_estabelecimento = ? AND (c.ativo IS NULL OR c.ativo != 'N')
                GROUP BY p.id_produto ORDER BY c.ordem, p.nome
            `;

            db.query(ssql, [id_estabelecimento], function (err, result) {
                if (err) return response.status(500).json({ error: err.message });
                
                const produtos = result.map(p => ({ ...p, preco: parseFloat(p.preco) }));
                
                return response.status(200).json({
                    esta_aberto: avaliacao.aberto,
                    latitude: latitude !== null ? parseFloat(latitude) : null,
                    longitude: longitude !== null ? parseFloat(longitude) : null,
                    taxa_base: taxa_base !== null ? parseFloat(taxa_base) : null,
                    preco_km: preco_km !== null ? parseFloat(preco_km) : null,
                    // Turno atual (se aberto) ou próximo turno aberto (se fechado), pulando dias com fechado = 1
                    configuracoes: {
                        abertura: turno ? turno.abertura : null,
                        fechamento: turno ? turno.fechamento : null,
                        dia_semana: turno ? turno.dia_semana : null,
                        dias_ate_abrir: turno ? turno.dias_ate_abrir : null
                    },
                    dia_semana_atual: agora.diaSemana,
                    horarios_semana: horariosSemana,
                    lista_produtos: produtos
                });
            });
        } catch (e) {
            console.error('[CardapioDigital] Erro ao montar horários:', e);
            return response.status(500).json({ error: e.message });
        }
    });
});

app.get("/categorias_digital/:id", function (request, response) {
    const slug = request.params.id;
    db.query("SELECT id_estabelecimento FROM estabelecimento WHERE slug = ?", [slug], function (err, estab) {
        if (err || estab.length === 0) return response.status(404).json({ error: "Não encontrado" });
        const id_estab = estab[0].id_estabelecimento;

        let ssql = `
            SELECT id_categoria, descricao AS categoria, url_icone 
            FROM produto_categoria 
            WHERE id_estabelecimento = ? 
              AND (ativo IS NULL OR ativo != 'N')
            ORDER BY ordem
        `;
        db.query(ssql, [id_estab], function (err, result) {
            if (err) return response.status(500).json({ error: err.message });
            return response.status(200).json(result);
        });
    });
});

// ESSE É NOVO — endpoint separado para as opções
// ESSE É NOVO — endpoint separado para as opções
app.get("/opcoes_digital/:id_produto", function (req, res) {
    const id_produto = req.params.id_produto; // ← essa linha estava faltando

    const ssql = `
        SELECT 
            o.id_opcao,
            o.descricao,
            o.ind_obrigatorio,
            o.qtd_max_escolha,
            o.ordem AS ordem_grupo,
            i.id_item,
            i.nome_item,
            i.vl_item,
            i.ordem AS ordem_item
        FROM produto_opcao o
        LEFT JOIN produto_opcao_item i ON i.id_opcao = o.id_opcao
        WHERE o.id_produto = ? AND o.ind_ativo = 'S'
        ORDER BY o.ordem, i.ordem
    `;

    db.query(ssql, [id_produto], (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        
        const grupos = [];
        rows.forEach(row => {
            let grupo = grupos.find(g => g.id_opcao === row.id_opcao);
            if (!grupo) {
                grupo = {
                    id_opcao: row.id_opcao,
                    descricao: row.descricao,
                    ind_obrigatorio: row.ind_obrigatorio,
                    qtd_max_escolha: row.qtd_max_escolha,
                    itens: []
                };
                grupos.push(grupo);
            }
            if (row.id_item) {
                grupo.itens.push({
                    id_item: row.id_item,
                    nome_item: row.nome_item,
                    vl_item: parseFloat(row.vl_item),
                    ordem: row.ordem_item
                });
            }
        });

        return res.status(200).json(grupos);
    });
});

// Listar categorias de despesa
app.get("/despesas/categorias", token.ValidateJWT, function (req, res) {
    const id_estabelecimento = req.id_estabelecimento;
    const ssql = "SELECT id_categoria, descricao FROM despesa_categoria ORDER BY descricao";

    db.query(ssql, function (err, result) {
        if (err) return res.status(500).json({ error: err.message });
        return res.status(200).json(result);
    });
});

// Cadastrar nova categoria de despesa
app.post("/despesas/categorias", token.ValidateJWT, function (req, res) {
    const { descricao } = req.body;
    const ssql = "INSERT INTO despesa_categoria (descricao) VALUES (?)";

    db.query(ssql, [descricao], function (err, result) {
        if (err) return res.status(500).json({ error: err.message });
        return res.status(201).json({ id_categoria: result.insertId });
    });
});

// Listar Despesas com Filtro de Data e Status
app.get("/despesas", token.ValidateJWT, function (req, res) {
    const id_estabelecimento = req.id_estabelecimento;
    const { dt_inicio, dt_fim, status } = req.query;

    let params = [id_estabelecimento];
    let ssql = `
        SELECT d.*, c.descricao as categoria_nome 
        FROM despesa d
        LEFT JOIN despesa_categoria c ON (c.id_categoria = d.id_categoria)
        WHERE d.id_estabelecimento = ? `;

    if (dt_inicio && dt_fim) {
        ssql += " AND d.data_vencimento BETWEEN ? AND ? ";
        params.push(dt_inicio, dt_fim);
    }

    if (status) {
        ssql += " AND d.status = ? ";
        params.push(status);
    }

    ssql += " ORDER BY d.data_vencimento ASC";

    db.query(ssql, params, function (err, result) {
        if (err) return res.status(500).json({ error: err.message });
        return res.status(200).json(result);
    });
});

// Cadastrar Despesa
app.post("/despesas", token.ValidateJWT, function (req, res) {
    const id_estabelecimento = req.id_estabelecimento;
    const { descricao, valor, data_vencimento, status, id_categoria, id_usuario } = req.body;

    const ssql = `
        INSERT INTO despesa (descricao, valor, data_vencimento, status, id_categoria, id_usuario, id_estabelecimento)
        VALUES (?, ?, ?, ?, ?, ?, ?)`;

    const params = [descricao, valor, data_vencimento, status || 'A', id_categoria, id_usuario, id_estabelecimento];

    db.query(ssql, params, function (err, result) {
        if (err) return res.status(500).json({ error: err.message });
        return res.status(201).json({ id_despesa: result.insertId, message: "Despesa lançada!" });
    });
});

// Baixar/Pagar Despesa (Alterar Status)
app.put("/despesas/:id/pagar", token.ValidateJWT, function (req, res) {
    const id_despesa = req.params.id;
    const id_estabelecimento = req.id_estabelecimento;
    const data_hoje = new Date().toISOString().split('T')[0]; // YYYY-MM-DD

    const ssql = `
        UPDATE despesa 
        SET status = 'P', data_pagamento = ? 
        WHERE id_despesa = ? AND id_estabelecimento = ?`;

    db.query(ssql, [data_hoje, id_despesa, id_estabelecimento], function (err, result) {
        if (err) return res.status(500).json({ error: err.message });
        if (result.affectedRows === 0) return res.status(403).json({ error: "Acesso negado ou registro não existe" });
        
        return res.status(200).json({ message: "Conta baixada com sucesso!" });
    });
});

// Excluir Despesa
app.delete("/despesas/:id", token.ValidateJWT, function (req, res) {
    const id_despesa = req.params.id;
    const id_estabelecimento = req.id_estabelecimento;

    const ssql = "DELETE FROM despesa WHERE id_despesa = ? AND id_estabelecimento = ?";

    db.query(ssql, [id_despesa, id_estabelecimento], function (err, result) {
        if (err) return res.status(500).json({ error: err.message });
        return res.status(200).json({ message: "Removido!" });
    });
});

app.get("/financeiro/resumo", token.ValidateJWT, function (req, res) {
    const id_est = req.id_estabelecimento;
    const { mes, ano } = req.query; // Ex: ?mes=03&ano=2026

    const ssql = `
        SELECT 
            (SELECT SUM(vl_total) FROM pedido WHERE id_estabelecimento = ? AND MONTH(dt_pedido) = ? AND YEAR(dt_pedido) = ? AND status NOT IN ('C', 'W')) as total_vendas,
            (SELECT SUM(valor) FROM despesa WHERE id_estabelecimento = ? AND MONTH(data_vencimento) = ? AND YEAR(data_vencimento) = ? AND status = 'P') as total_despesas_pagas
    `;

    db.query(ssql, [id_est, mes, ano, id_est, mes, ano], function (err, result) {
        if (err) return res.status(500).json({ error: err.message });
        return res.status(200).json(result[0]);
    });
});

// --- COLA ESSA FUNÇÃO AQUI (Faltou ela) ---
function executeQuery(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.query(sql, params, (err, results) => {
            if (err) return reject(err);
            resolve(results);
        });
    });
}

// ===================================================================================
// Coluna do comprovante Pix (ignora se já existir)
(async () => {
    try { await executeQuery('ALTER TABLE pedido ADD COLUMN comprovante_enviado TINYINT(1) NOT NULL DEFAULT 0'); }
    catch (e) { if (e.code !== 'ER_DUP_FIELDNAME') console.error('[Boot] comprovante_enviado:', e.message); }
})();

// VÍNCULO AUTOMÁTICO DO MOTOBOY NO PEDIDO (Cardápio Digital + Balcão/PDV)
// Pedido com entrega (vl_entrega > 0 ou local_consumo ENTREGA/DELIVERY) grava pedido.id_motorista:
//   1) o id_motorista enviado no payload (só se pertencer ao mesmo estabelecimento);
//   2) senão, o primeiro motoboy 'online' do estabelecimento.
// Nunca derruba a criação do pedido: se falhar, só loga.
// ===================================================================================
function pedidoTemEntrega(vlEntrega, localConsumo) {
    const local = String(localConsumo || '').trim().toUpperCase();
    return Number(vlEntrega) > 0 || local === 'ENTREGA' || local === 'DELIVERY';
}

async function vincularMotoboyAoPedido(idPedido, idEstabelecimento, vlEntrega, localConsumo, idMotoristaPayload = null) {
    try {
        if (!pedidoTemEntrega(vlEntrega, localConsumo)) return null;

        let idMotorista = null;

        const idPayload = Number(idMotoristaPayload);
        if (Number.isInteger(idPayload) && idPayload > 0) {
            const m = await executeQuery(
                'SELECT id_motorista FROM motorista WHERE id_motorista = ? AND id_estabelecimento = ? LIMIT 1',
                [idPayload, idEstabelecimento]
            );
            if (m.length) idMotorista = m[0].id_motorista;
        }

        if (!idMotorista) {
            const online = await executeQuery(
                `SELECT id_motorista FROM motorista
                  WHERE id_estabelecimento = ? AND status_trabalho = 'online'
                  ORDER BY id_motorista ASC LIMIT 1`,
                [idEstabelecimento]
            );
            if (online.length) idMotorista = online[0].id_motorista;
        }

        if (!idMotorista) return null;

        await executeQuery(
            'UPDATE pedido SET id_motorista = ? WHERE id_pedido = ? AND id_estabelecimento = ?',
            [idMotorista, idPedido, idEstabelecimento]
        );
        return idMotorista;
    } catch (e) {
        console.error(`[Motoboy] Falha ao vincular motoboy ao pedido ${idPedido}:`, e.message);
        return null;
    }
}


// ===================================================================================
// TAXA DA PLATAFORMA 99BURGER + LEDGER DE REPASSE (conta corrente de compensação)
//
// Pix online : application_fee = comissão (+ taxa do motoboy só se SPLIT_INCLUI_TAXA_MOTOBOY=true) (+ saldo devedor antigo, se houver)
// Dinheiro/Cartão no CARDÁPIO DIGITAL (session_id preenchido): SOMENTE quando o pedido é finalizado
//   ('F') grava um DÉBITO em repasse_lancamento (idempotente por id_pedido). Pedidos do balcão/PDV
//   (session_id nulo ou vazio) NUNCA geram débito. Cancelado ('C') => cancela o débito ainda em aberto.
// Próximo Pix da loja: o débito é RESERVADO e embutido no application_fee; ao aprovar vira
// CONFIRMADO; se o Pix for cancelado/expirar/for estornado, a reserva é LIBERADA (volta ao débito).
//
// Variáveis de ambiente (todas opcionais):
//   COMISSAO_LIMITE_FAIXA=10           pedidos até esse valor pagam 1%, acima pagam 2%
//   SPLIT_INCLUI_TAXA_MOTOBOY=true     inclui a taxa de entrega no application_fee (padrão: false)
//   REPASSE_TETO_PERCENTUAL=95         teto (% do Pix) do application_fee total (taxa do pedido + abatimento)
//   REPASSE_MINIMO_LOJISTA=1           valor mínimo (R$) que sempre sobra para o lojista no Pix
//   PIX_EXPIRA_MINUTOS=60              validade do QR Code (0 = padrão do Mercado Pago)
// ===================================================================================
const crypto = require('crypto');

const LIMITE_FAIXA_COMISSAO = Number(process.env.COMISSAO_LIMITE_FAIXA || 10);
// Padrão FALSE: a taxa de entrega cai na hora na conta MP da loja (que paga o motoboy no repasse das 03:50).
// Só inclui a taxa de entrega no application_fee se SPLIT_INCLUI_TAXA_MOTOBOY=true. Vale p/ /pix/gerar e registrarDebitoRepasse.
const SPLIT_INCLUI_TAXA_MOTOBOY = process.env.SPLIT_INCLUI_TAXA_MOTOBOY === "true";
const TETO_ABATIMENTO_PERCENTUAL = (() => {
    const n = Number(process.env.REPASSE_TETO_PERCENTUAL);
    return Number.isFinite(n) && n > 0 && n <= 100 ? n : 95;
})();
const MINIMO_LOJISTA_CENTS = (() => {
    const n = Number(process.env.REPASSE_MINIMO_LOJISTA ?? 1);
    return Math.round((Number.isFinite(n) && n >= 0 ? n : 1) * 100);
})();
const PIX_EXPIRA_MINUTOS = Number(process.env.PIX_EXPIRA_MINUTOS || 60);

function emCentavos(v) { return Math.round((Number(v) || 0) * 100); }

// Slug tolerante: ignora maiúsculas/minúsculas, espaços e barras sobrando (ex.: " Kadds-Burguers/ ")
function normalizarSlug(s) {
    let v = String(s ?? '');
    try { v = decodeURIComponent(v); } catch (e) { /* mantém como veio */ }
    return v.trim().replace(/^\/+|\/+$/g, '').trim().toLowerCase();
}

// CPF com dígito verificador (o Mercado Pago recusa o Pix inteiro se o CPF for inválido)
function cpfValido(cpf) {
    const c = String(cpf || '').replace(/\D/g, '');
    if (c.length !== 11 || /^(\d)\1{10}$/.test(c)) return false;
    for (let t = 9; t < 11; t++) {
        let soma = 0;
        for (let i = 0; i < t; i++) soma += Number(c[i]) * (t + 1 - i);
        const dv = ((soma * 10) % 11) % 10;
        if (dv !== Number(c[t])) return false;
    }
    return true;
}
function emailValido(e) {
    const v = String(e || '').trim();
    return v.length <= 100 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
}
function deCentavos(c) { return Number((c / 100).toFixed(2)); }

// Até LIMITE => 1% | Acima do LIMITE => 2%. O Mercado Pago cobra a taxa dele do lojista, separado desta.
function calcularTaxaPlataforma(valor) {
    const percentual = Number(valor) > LIMITE_FAIXA_COMISSAO ? 0.02 : 0.01;
    return deCentavos(Math.round(emCentavos(valor) * percentual));
}

// Pedido do Cardápio Digital = tem session_id preenchido. Balcão/PDV/telefone/Delphi nunca têm.
function ehPedidoCardapioDigital(sessionId) {
    return String(sessionId || '').trim() !== '';
}

// Mantém pedido.vl_comissao sempre coerente com o vl_total atual:
//   Cardápio Digital  -> calcularTaxaPlataforma(vl_total)  (mesma regra do application_fee e do ledger)
//   Balcão/PDV        -> 0.00 (nunca gera cobrança)
// Aceita uma conexão de transação (conn) ou usa o pool normal. Nunca lança erro (não derruba o fluxo do pedido).
async function sincronizarComissaoPedido(id_pedido, conn = null) {
    try {
        const run = (sql, params) => conn ? queryConn(conn, sql, params) : executeQuery(sql, params);
        const rows = await run('SELECT vl_total, session_id, mp_payment_id FROM pedido WHERE id_pedido = ?', [id_pedido]);
        if (!rows.length) return null;
        const comissao = (ehPedidoCardapioDigital(rows[0].session_id) || rows[0].mp_payment_id) ? calcularTaxaPlataforma(rows[0].vl_total) : 0;
        await run('UPDATE pedido SET vl_comissao = ? WHERE id_pedido = ? AND (vl_comissao IS NULL OR vl_comissao <> ?)', [comissao, id_pedido, comissao]);
        return comissao;
    } catch (e) {
        console.error(`[Comissão] Falha ao sincronizar vl_comissao do pedido ${id_pedido}:`, e.message);
        return null;
    }
}

// date_of_expiration do Mercado Pago (relógio de Brasília, sem horário de verão)
function dataExpiracaoPix(minutos) {
    const alvo = new Date(Date.now() + minutos * 60 * 1000 - 3 * 60 * 60 * 1000);
    return alvo.toISOString().replace('Z', '-03:00');
}

// Grava o débito (taxa do motoboy + comissão) de um pedido do cardápio digital pago FORA do Pix online.
// Só gera débito se: status = 'F' + session_id preenchido (cardápio digital) + pagamento não é Pix online.
// Idempotente: nunca duplica o id_pedido, mesmo que o status 'F' seja salvo mais de uma vez.
async function registrarDebitoRepasse(id_pedido, id_estabelecimento = null, { ignorarStatus = false } = {}) {
    const params = [id_pedido];
    let filtroEstab = '';
    if (id_estabelecimento) {
        filtroEstab = 'AND p.id_estabelecimento = ?';
        params.push(id_estabelecimento);
    }

    const rows = await executeQuery(
        `SELECT p.id_pedido, p.id_estabelecimento, p.status, p.forma_pagamento, p.vl_total, p.vl_entrega,
                p.local_consumo, p.session_id, p.mp_payment_id, p.mp_status, p.placa, p.id_motorista, e.mp_access_token
           FROM pedido p
           INNER JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
          WHERE p.id_pedido = ? ${filtroEstab}`,
        params
    );
    if (rows.length === 0) return { registrado: false, motivo: 'pedido_nao_encontrado' };
    const p = rows[0];

    // Só pedido FINALIZADO gera débito
    if (!ignorarStatus && String(p.status || '').toUpperCase() !== 'F') return { registrado: false, motivo: 'pedido_nao_finalizado' };

    // Só pedido do Cardápio Digital (balcão/PDV tem session_id nulo ou vazio)
    // Exceção: pedido do PDV vindo do WhatsApp recebe session_id 'wa-...' e também gera débito
    if (String(p.session_id || '').trim() === '') return { registrado: false, motivo: 'fora_do_cardapio_digital' };

    // Garante pedido.vl_comissao correto (vl_total pode ter mudado depois da criação), mesmo p/ Pix online
    await sincronizarComissaoPedido(p.id_pedido);

    // Pix online já teve a comissão cobrada na hora (application_fee) — não gera débito
    const formaPag = String(p.forma_pagamento || '').toUpperCase();
    // Só conta como pago quando o Mercado Pago aprovou: QR gerado e não pago continua devendo a comissão
    let pixAprovado = String(p.mp_status || '').toLowerCase() === 'approved';
    if (!pixAprovado && p.mp_payment_id && p.mp_status !== 'manual') {
        try {
            // confere direto no MP, caso o webhook tenha se perdido
            const mp = await consultarPagamentoMP(p.mp_payment_id);
            pixAprovado = mp.encontrado && mp.status === 'approved';
        } catch (e) {
            console.error(`[Ledger] Pedido ${id_pedido}: não deu para consultar o Pix ${p.mp_payment_id}, débito NÃO gravado (conferir):`, e.message);
            return { registrado: false, motivo: 'falha_ao_consultar_pix' };
        }
    }
    if (formaPag.includes('PIX') && pixAprovado) return { registrado: false, motivo: 'pix_online_ja_dividido' };

    const lojaComSplit = !!p.mp_access_token && p.mp_access_token !== process.env.MP_ACCESS_TOKEN;
    if (!lojaComSplit) return { registrado: false, motivo: 'loja_sem_conta_mercado_pago_vinculada' };

    const ehEntrega = String(p.local_consumo || '').toUpperCase() === 'DELIVERY';
    const taxaMotoboy = (ehEntrega && SPLIT_INCLUI_TAXA_MOTOBOY) ? deCentavos(emCentavos(p.vl_entrega)) : 0;
    const comissao = calcularTaxaPlataforma(p.vl_total);
    if (taxaMotoboy + comissao <= 0) return { registrado: false, motivo: 'valor_zerado' };

    let idMotorista = p.id_motorista || null;
    if (!idMotorista && p.placa) {
        try {
            const m = await executeQuery('SELECT id_motorista FROM motorista WHERE placa = ? LIMIT 1', [p.placa]);
            idMotorista = m.length ? m[0].id_motorista : null;
        } catch (e) { /* motorista é opcional no ledger */ }
    }

    // Trava de idempotência: o NOT EXISTS protege mesmo sem UNIQUE no banco; o IGNORE cobre a corrida entre
    // duas requisições simultâneas quando o UNIQUE (id_pedido) existe.
    const r = await executeQuery(
        `INSERT IGNORE INTO repasse_lancamento
            (id_estabelecimento, id_pedido, id_motorista, forma_pagamento,
             vl_taxa_motoboy, vl_comissao, vl_motoboy_aberto, vl_comissao_aberto, status)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'ABERTO' FROM DUAL
          WHERE NOT EXISTS (SELECT 1 FROM repasse_lancamento WHERE id_pedido = ?)`,
        [p.id_estabelecimento, p.id_pedido, idMotorista, String(p.forma_pagamento || '').slice(0, 50),
         taxaMotoboy, comissao, taxaMotoboy, comissao, p.id_pedido]
    );

    console.log(`[Ledger] Pedido ${id_pedido}: débito motoboy ${taxaMotoboy.toFixed(2)} + comissão ${comissao.toFixed(2)} (${r.affectedRows === 1 ? 'novo' : 'já existia'})`);
    return { registrado: r.affectedRows === 1, vl_taxa_motoboy: taxaMotoboy, vl_comissao: comissao };
}

// Pedido cancelado: zera a parte do débito que ainda está EM ABERTO (inclusive se já foi abatida em parte).
// O que já foi quitado/confirmado em um Pix anterior não volta sozinho (exigiria estorno do application_fee).
// Linhas já abatidas por uma reserva ainda pendente não são restauradas depois, pois ficam CANCELADO.
async function cancelarDebitoRepasse(id_pedido, id_estabelecimento = null) {
    const params = [id_pedido];
    let filtroEstab = '';
    if (id_estabelecimento) {
        filtroEstab = 'AND id_estabelecimento = ?';
        params.push(id_estabelecimento);
    }
    await executeQuery(
        `UPDATE repasse_lancamento
            SET status = 'CANCELADO', vl_motoboy_aberto = 0, vl_comissao_aberto = 0
          WHERE id_pedido = ? AND status = 'ABERTO' ${filtroEstab}`,
        params
    );
}

// Devolve ao débito o que uma compensação tinha abatido
async function restaurarCompensacoesConn(conn, linhas) {
    for (const c of linhas) {
        // só quem conseguir trocar o status restaura (evita restaurar duas vezes)
        const marca = await queryConn(
            conn,
            `UPDATE repasse_compensacao SET status = 'LIBERADO'
              WHERE id_compensacao = ? AND status IN ('RESERVADO', 'CONFIRMADO')`,
            [c.id_compensacao]
        );
        if (marca.affectedRows !== 1) continue;

        await queryConn(
            conn,
            `UPDATE repasse_lancamento
                SET vl_motoboy_aberto  = vl_motoboy_aberto + ?,
                    vl_comissao_aberto = vl_comissao_aberto + ?,
                    status = 'ABERTO', dt_quitacao = NULL
              WHERE id_lancamento = ? AND status <> 'CANCELADO'`,
            [c.vl_taxa_motoboy, c.vl_comissao, c.id_lancamento]
        );
    }
}

// Reservas de Pix que nunca foram pagos (QR expirou) voltam para o débito
async function liberarReservasVencidasConn(conn, id_estabelecimento) {
    const minutos = (PIX_EXPIRA_MINUTOS > 0 ? PIX_EXPIRA_MINUTOS : 24 * 60) + 15;
    const vencidas = await queryConn(
        conn,
        `SELECT c.id_compensacao, c.id_lancamento, c.vl_taxa_motoboy, c.vl_comissao
           FROM repasse_compensacao c
           LEFT JOIN pedido p ON p.mp_payment_id = c.mp_payment_id
          WHERE c.id_estabelecimento = ?
            AND c.status = 'RESERVADO'
            AND c.dt_criacao < DATE_SUB(NOW(), INTERVAL ? MINUTE)
            AND (p.id_pedido IS NULL OR COALESCE(p.mp_status, '') <> 'approved')`,
        [id_estabelecimento, minutos]
    );
    await restaurarCompensacoesConn(conn, vencidas);
}

// Reserva (FIFO) o saldo devedor da loja para embutir no application_fee deste Pix.
// baseFeeCents = comissão + taxa do motoboy deste próprio pedido.
async function reservarCompensacao(id_estabelecimento, valorPix, baseFeeCents, reservaRef) {
    const vazio = { motoCents: 0, comCents: 0, totalCents: 0 };
    // Teto do application_fee TOTAL (taxa do pedido + abatimento): 95% do Pix, sempre sobrando o mínimo do lojista
    const tetoPercentCents = Math.floor(emCentavos(valorPix) * TETO_ABATIMENTO_PERCENTUAL / 100);
    const tetoMinimoCents = emCentavos(valorPix) - MINIMO_LOJISTA_CENTS;
    const tetoCents = Math.min(tetoPercentCents, tetoMinimoCents);
    let folga = tetoCents - baseFeeCents;
    if (folga <= 0) return vazio;

    const { conn, liberar } = await obterConexaoTransacao();
    try {
        await queryConn(conn, 'START TRANSACTION');
        await liberarReservasVencidasConn(conn, id_estabelecimento);

        const abertos = await queryConn(
            conn,
            `SELECT id_lancamento, vl_motoboy_aberto, vl_comissao_aberto
               FROM repasse_lancamento
              WHERE id_estabelecimento = ? AND status = 'ABERTO'
              ORDER BY id_lancamento
              FOR UPDATE`,
            [id_estabelecimento]
        );

        let motoTotal = 0;
        let comTotal = 0;

        for (const l of abertos) {
            if (folga <= 0) break;

            const motoAberto = emCentavos(l.vl_motoboy_aberto);
            const comAberto = emCentavos(l.vl_comissao_aberto);

            const m = Math.min(motoAberto, folga); folga -= m;   // taxa do motoboy primeiro
            const c = Math.min(comAberto, folga); folga -= c;
            if (m + c <= 0) continue;

            const restaMoto = motoAberto - m;
            const restaCom = comAberto - c;
            const quitado = (restaMoto + restaCom) === 0;

            await queryConn(
                conn,
                `UPDATE repasse_lancamento
                    SET vl_motoboy_aberto = ?, vl_comissao_aberto = ?,
                        status = ?, dt_quitacao = ${quitado ? 'NOW()' : 'NULL'}
                  WHERE id_lancamento = ?`,
                [deCentavos(restaMoto), deCentavos(restaCom), quitado ? 'QUITADO' : 'ABERTO', l.id_lancamento]
            );

            await queryConn(
                conn,
                `INSERT INTO repasse_compensacao
                    (id_lancamento, id_estabelecimento, reserva_ref, vl_taxa_motoboy, vl_comissao, status)
                 VALUES (?, ?, ?, ?, ?, 'RESERVADO')`,
                [l.id_lancamento, id_estabelecimento, reservaRef, deCentavos(m), deCentavos(c)]
            );

            motoTotal += m;
            comTotal += c;
        }

        await queryConn(conn, 'COMMIT');
        return { motoCents: motoTotal, comCents: comTotal, totalCents: motoTotal + comTotal };
    } catch (err) {
        try { await queryConn(conn, 'ROLLBACK'); } catch (e) { /* ignora */ }
        throw err;
    } finally {
        liberar();
    }
}

// Pix cancelado / estornado / falhou ao gerar: devolve o valor reservado (ou já confirmado) ao débito
async function liberarCompensacoes({ reservaRef = null, mpPaymentId = null }) {
    if (!reservaRef && !mpPaymentId) return;

    const { conn, liberar } = await obterConexaoTransacao();
    try {
        await queryConn(conn, 'START TRANSACTION');
        const linhas = await queryConn(
            conn,
            `SELECT id_compensacao, id_lancamento, vl_taxa_motoboy, vl_comissao
               FROM repasse_compensacao
              WHERE status IN ('RESERVADO', 'CONFIRMADO')
                AND ${reservaRef ? 'reserva_ref = ?' : 'mp_payment_id = ?'}
              FOR UPDATE`,
            [reservaRef || String(mpPaymentId)]
        );
        await restaurarCompensacoesConn(conn, linhas);
        await queryConn(conn, 'COMMIT');
    } catch (err) {
        try { await queryConn(conn, 'ROLLBACK'); } catch (e) { /* ignora */ }
        throw err;
    } finally {
        liberar();
    }
}

// Cancela/estorna o Pix de um pedido no Mercado Pago. Devolve 'refunded' | 'cancelled' | null.
// Se o Pix estava pago e o estorno FALHAR, lança erro (codigoHttp 502): o pedido NÃO pode ser
// marcado como cancelado com o dinheiro ainda na conta da loja.
async function estornarPixDoPedido(pedido, id_pedido) {
    const ehPix = pedido.forma_pagamento && String(pedido.forma_pagamento).toUpperCase().includes('PIX');
    if (!(pedido.mp_payment_id && Number(pedido.vl_total) > 0 && ehPix)) return null;

    const tokenMP = pedido.mp_access_token || process.env.MP_ACCESS_TOKEN;
    const headersMP = { 'Authorization': `Bearer ${tokenMP}` };
    const TIMEOUT_MP = 15000; // nunca deixa a requisição (e a transação do banco) pendurada

    try {
        const consulta = await axios.get(
            `https://api.mercadopago.com/v1/payments/${pedido.mp_payment_id}`,
            { headers: headersMP, timeout: TIMEOUT_MP }
        );
        const statusMP = consulta.data.status;

        if (statusMP === 'approved') {
            await axios.post(
                `https://api.mercadopago.com/v1/payments/${pedido.mp_payment_id}/refunds`,
                {},
                { headers: { ...headersMP, 'X-Idempotency-Key': `refund-pedido-${id_pedido}` }, timeout: TIMEOUT_MP }
            );
            console.log(`✅ Pix do pedido ${id_pedido} estornado com sucesso usando a conta da loja!`);
            return 'refunded';
        }

        if (statusMP === 'pending' || statusMP === 'in_process') {
            await axios.put(
                `https://api.mercadopago.com/v1/payments/${pedido.mp_payment_id}`,
                { status: 'cancelled' },
                { headers: headersMP, timeout: TIMEOUT_MP }
            );
            console.log(`🚫 Cobrança Pix do pedido ${id_pedido} cancelada no Mercado Pago.`);
            return 'cancelled';
        }

        console.log(`ℹ️ Pedido ${id_pedido}: pagamento MP está '${statusMP}', nada a estornar.`);
        return (statusMP === 'refunded' || statusMP === 'cancelled') ? statusMP : null;
    } catch (mpErr) {
        console.error(`❌ Erro na API do Mercado Pago (pedido ${id_pedido}) status=${mpErr.response?.status || 'sem resposta'} code=${mpErr.code || '-'}:`, mpErr.response?.data || mpErr.message);
        const erro = new Error('Não foi possível estornar o Pix no Mercado Pago. O pedido NÃO foi cancelado. Tente novamente.');
        erro.codigoHttp = 502;
        throw erro;
    }
}

// URL pública desta API (usada no notification_url do Mercado Pago).
// Ordem: API_PUBLIC_URL -> RENDER_EXTERNAL_URL (definida automaticamente pelo Render) -> padrão abaixo.
// Troque o padrão pela URL real do seu serviço no Render (ou defina PIX_WEBHOOK_URL_PADRAO).
const PIX_WEBHOOK_URL_PADRAO = process.env.PIX_WEBHOOK_URL_PADRAO || 'https://sua-api.onrender.com';
function urlPublicaDaApi() {
    const candidatas = [process.env.API_PUBLIC_URL, process.env.RENDER_EXTERNAL_URL, PIX_WEBHOOK_URL_PADRAO];
    for (const c of candidatas) {
        const v = String(c || '').trim().replace(/\/+$/, '');
        if (!v || v.includes('sua-api.onrender.com')) continue; // ignora o placeholder não configurado
        return v;
    }
    return '';
}

const pixGerarHandler = async (req, res) => {
    let reservaRef = null; // reserva do saldo devedor (ledger) feita para este Pix
    try {
        const { id_pedido, slug, id_estabelecimento, transaction_amount, description, payer, vl_entrega: vl_entrega_body } = req.body;
        let vl_entrega = vl_entrega_body;

        // 🛑 Antifraude da entrega ANTES de gerar a cobrança (senão o cliente pagaria um Pix com frete errado)
        if (req.body.local_consumo !== undefined && slug && pedidoEhEntrega(req.body)) {
            try {
                await validarEntregaPublica(slug, req.body);
            } catch (e) {
                return res.status(e.status || 500).json({ error: e.message });
            }
        } else if (slug && req.body.local_consumo === undefined) {
            return res.status(400).json({ error: "Requisição de Pix inválida." });
        }

        // 🛑 Cardápio Digital (ainda sem pedido): confere itens e total ANTES de criar a cobrança
        if (!id_pedido && req.body.local_consumo !== undefined) {
            const { itens, vl_subtotal } = req.body;
            if (!slug || !Array.isArray(itens) || !itens.length) {
                return res.status(400).json({ error: "Atualize a página e tente gerar o Pix novamente." });
            }
            // sem telefone no corpo não há como calcular o ticket aqui: o /pedidos/publico confere
            const foneOferta = req.body.fone_cliente || req.body.telefone || payer?.phone;
            const erroPreco = await conferirPrecosItens(slug, itens, foneOferta, !!foneOferta);
            if (erroPreco) return res.status(400).json({ error: erroPreco });

            const soma = itens.reduce((acc, i) => acc + emCentavos(i.vl_total), 0);
            if (Math.abs(soma - emCentavos(vl_subtotal)) > 1 ||
                Math.abs(soma + emCentavos(vl_entrega) - emCentavos(transaction_amount)) > 1) {
                return res.status(400).json({ error: "Os valores do pedido não conferem. Atualize a página e tente de novo." });
            }
        }

        // 1. Busca a loja e o token do Mercado Pago.
        //    O PEDIDO é a fonte da verdade (loja, valor e frete): o front não consegue trocar a loja nem o valor
        //    para fugir da comissão (application_fee).
        let pedidoDb = null;
        if (id_pedido) {
            const pr = await executeQuery(
                'SELECT id_pedido, id_estabelecimento, vl_total, vl_entrega, status FROM pedido WHERE id_pedido = ? LIMIT 1',
                [id_pedido]
            );
            if (!pr.length) return res.status(404).json({ error: "Pedido não encontrado." });
            pedidoDb = pr[0];
        }

        let tokenMP = null;
        let idEstabLoja = null;
        const slugNorm = normalizarSlug(slug);
        if (pedidoDb || slugNorm || id_estabelecimento) {
            const estab = pedidoDb
                ? await executeQuery(
                    "SELECT id_estabelecimento, mp_access_token FROM estabelecimento WHERE id_estabelecimento = ? LIMIT 1",
                    [pedidoDb.id_estabelecimento]
                )
                : await executeQuery(
                    "SELECT id_estabelecimento, mp_access_token FROM estabelecimento WHERE LOWER(TRIM(slug)) = ? OR id_estabelecimento = ? LIMIT 1",
                    [slugNorm, id_estabelecimento || 0]
                );
            // Loja informada mas inexistente: NÃO cai no token da plataforma (o Pix sairia sem comissão e na conta errada)
            if (estab.length === 0) {
                console.warn(`[PIX] Estabelecimento não encontrado (pedido=${id_pedido || '-'} slug="${slug || ''}" id=${id_estabelecimento || '-'})`);
                return res.status(404).json({ error: "Estabelecimento não encontrado." });
            }
            idEstabLoja = estab[0].id_estabelecimento;
            if (estab[0].mp_access_token) tokenMP = estab[0].mp_access_token;
        }

        // 2. Se a loja ainda não tiver token no banco, usa o .env como plano B
        if (!tokenMP) {
            tokenMP = process.env.MP_ACCESS_TOKEN;
        }

        if (!tokenMP) {
            return res.status(400).json({ 
                error: "Estabelecimento sem credencial do Mercado Pago configurada." 
            });
        }

        // 3. Trata os dados do pagador (qualquer dado inválido é descartado: o Pix NUNCA deve falhar por isso)
        const nomeCompleto = String(payer?.first_name || 'Cliente').replace(/[^\p{L}\s'.-]/gu, ' ').replace(/\s+/g, ' ').trim() || 'Cliente';
        const partesNome = nomeCompleto.split(" ");
        const primeironome = (partesNome[0] || 'Cliente').slice(0, 40);
        const sobrenome = (partesNome.slice(1).join(" ") || 'Cliente').slice(0, 40);

        const payerData = {
            email: emailValido(payer?.email) ? String(payer.email).trim() : 'cliente@99burger.com',
            first_name: primeironome,
            last_name: sobrenome
        };

        const cpfInformado = payer?.cpf || payer?.identification?.number;
        if (cpfInformado && cpfValido(cpfInformado)) {
            payerData.identification = {
                type: 'CPF',
                number: String(cpfInformado).replace(/\D/g, "")
            };
        }

        // 4. Monta o pagamento e calcula a taxa da plataforma
        // Arredonda em centavos: 24.99 + 15 no JS dá 39.989999999999995 e o Mercado Pago recusa mais de 2 casas decimais
        let valor = deCentavos(emCentavos(transaction_amount));
        if (pedidoDb) {
            const valorPedido = deCentavos(emCentavos(pedidoDb.vl_total));
            if (Math.abs(valor - valorPedido) > 0.01) {
                console.warn(`[PIX] Pedido ${id_pedido}: valor enviado pelo front (${valor.toFixed(2)}) diferente do pedido (${valorPedido.toFixed(2)}). Usando o do pedido.`);
            }
            valor = valorPedido;
            vl_entrega = pedidoDb.vl_entrega;
        }
        if (!valor || valor <= 0) {
            return res.status(400).json({ error: "Valor do pedido inválido." });
        }

        const pagamentoBody = {
            transaction_amount: valor,
            description: description || `Pedido #${id_pedido}`,
            payment_method_id: 'pix',
            payer: payerData
        };

        // Webhook do Mercado Pago: API_PUBLIC_URL -> RENDER_EXTERNAL_URL (o Render define sozinho) -> URL padrão
        const webhookBaseUrl = urlPublicaDaApi();
        if (webhookBaseUrl) {
            pagamentoBody.notification_url = `${webhookBaseUrl}/pix/webhook`;
        } else {
            console.warn('[PIX] Sem URL pública para o webhook: configure API_PUBLIC_URL ou PIX_WEBHOOK_URL_PADRAO.');
        }

        // QR Code com validade (o saldo reservado no ledger precisa de um prazo para ser liberado)
        if (PIX_EXPIRA_MINUTOS > 0) {
            pagamentoBody.date_of_expiration = dataExpiracaoPix(PIX_EXPIRA_MINUTOS);
        }

        // application_fee só funciona com o token OAuth da loja (conta diferente da sua).
        // Se caiu no plano B (.env = sua própria conta), não cobra taxa.
        // application_fee = comissão + taxa do motoboy + saldo devedor antigo (dinheiro/cartão)
        const usandoTokenDaPlataforma = tokenMP === process.env.MP_ACCESS_TOKEN;
        if (!usandoTokenDaPlataforma) {
            const comissao = calcularTaxaPlataforma(valor);
            const entregaInformada = Math.min(Math.max(Number(vl_entrega) || 0, 0), valor);
            const taxaMotoboy = SPLIT_INCLUI_TAXA_MOTOBOY ? entregaInformada : 0;
            const baseCents = emCentavos(comissao) + emCentavos(taxaMotoboy);

            let abatidoCents = 0;
            if (idEstabLoja) {
                try {
                    reservaRef = crypto.randomBytes(16).toString('hex');
                    const comp = await reservarCompensacao(idEstabLoja, valor, baseCents, reservaRef);
                    abatidoCents = comp.totalCents;
                    if (abatidoCents === 0) reservaRef = null; // nada foi reservado
                } catch (e) {
                    console.error('[Ledger] Falha ao reservar saldo devedor (Pix segue só com a taxa do pedido):', e.message);
                    reservaRef = null;
                    abatidoCents = 0;
                }
            }

            const feeCents = baseCents + abatidoCents;
            if (feeCents > 0) {
                pagamentoBody.application_fee = deCentavos(feeCents);
                console.log(`[PIX] Pedido ${id_pedido}: valor ${valor.toFixed(2)} | comissão ${comissao.toFixed(2)} | motoboy ${taxaMotoboy.toFixed(2)} | saldo anterior abatido ${deCentavos(abatidoCents).toFixed(2)} | application_fee ${deCentavos(feeCents).toFixed(2)}`);
            }
        }

        // 5. Cria o Pix no Mercado Pago com a chave específica da lanchonete
        const chamarMP = (body) => axios.post(
            'https://api.mercadopago.com/v1/payments',
            body,
            {
                timeout: 20000,
                headers: {
                    'Authorization': `Bearer ${tokenMP}`,
                    'X-Idempotency-Key': `pedido_${id_pedido}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
                    'Content-Type': 'application/json'
                }
            }
        );

        let responseMP;
        try {
            responseMP = await chamarMP(pagamentoBody);
        } catch (e1) {
            const st = e1.response?.status;
            console.error(`[PIX] 1ª tentativa falhou (status=${st || 'sem resposta'}) body enviado:`, JSON.stringify(pagamentoBody), '| resposta MP:', JSON.stringify(e1.response?.data || e1.message));

            // 400 com saldo devedor embutido no application_fee: devolve a reserva e tenta de novo só com a comissão do pedido
            if (st === 400 && reservaRef && pagamentoBody.application_fee) {
                try { await liberarCompensacoes({ reservaRef }); } catch (e) { console.error('[Ledger] Falha ao liberar reserva no retry:', e.message); }
                reservaRef = null;
                const baseFee = deCentavos(emCentavos(calcularTaxaPlataforma(valor)) + (SPLIT_INCLUI_TAXA_MOTOBOY ? emCentavos(Math.min(Math.max(Number(vl_entrega) || 0, 0), valor)) : 0));
                const corpo2 = { ...pagamentoBody };
                if (baseFee > 0) corpo2.application_fee = baseFee; else delete corpo2.application_fee;
                responseMP = await chamarMP(corpo2);
            } else {
                throw e1;
            }
        }

        const paymentData = responseMP.data;
        const mp_payment_id = paymentData.id;
        const mp_qr_code = paymentData.point_of_interaction.transaction_data.qr_code;
        const mp_qr_code_base64 = paymentData.point_of_interaction.transaction_data.qr_code_base64;
        const mp_status = paymentData.status;

        // Amarra a reserva do ledger ao pagamento criado
        if (reservaRef) {
            try {
                await executeQuery('UPDATE repasse_compensacao SET mp_payment_id = ? WHERE reserva_ref = ?', [String(mp_payment_id), reservaRef]);
            } catch (e) {
                console.error('[Ledger] Falha ao vincular reserva ao pagamento', mp_payment_id, e.message);
            }
        }

        // 6. Salva os dados do Pix gerado no pedido
        const sqlUpdate = "UPDATE pedido SET mp_payment_id = ?, mp_qr_code = ?, mp_status = ? WHERE id_pedido = ?";
        if (id_pedido) {
            db.query(sqlUpdate, [mp_payment_id, mp_qr_code, mp_status, id_pedido]);
        }

        return res.status(200).json({
            id_pedido,
            mp_payment_id,
            mp_qr_code,
            mp_qr_code_base64,
            mp_status
        });

    } catch (error) {
        if (reservaRef) {
            try { await liberarCompensacoes({ reservaRef }); } catch (e) { console.error('[Ledger] Falha ao liberar reserva:', e.message); }
        }
        console.error("Erro no Mercado Pago:", error.response?.data || error.message);
        return res.status(500).json({ 
            error: "Erro ao gerar PIX no Mercado Pago.",
            detalhes: error.response?.data || error.message 
        });
    }
};
app.post("/pix/gerar", pixGerarHandler);

// ===================================================================================
// PIX: confirmação + notificação criada pelo SERVIDOR (idempotente e atômica)
// Usada por: POST /pix/webhook, GET /pix/status/:payment_id e POST /pix/reprocessar-pendentes
// Status do pedido: 'W' = aguardando pagamento Pix (invisível para o estabelecimento),
//                   'A' = aberto na fila. A transição W -> A só acontece aqui, com o Pix aprovado.
// ===================================================================================

function obterConexaoTransacao() {
    return new Promise((resolve, reject) => {
        if (typeof db.getConnection !== 'function') {
            return resolve({ conn: db, liberar: () => {} });
        }
        db.getConnection((err, conn) => {
            if (err) return reject(err);
            resolve({ conn, liberar: () => conn.release() });
        });
    });
}

function queryConn(conn, sql, params = []) {
    return new Promise((resolve, reject) => {
        conn.query(sql, params, (err, results) => (err ? reject(err) : resolve(results)));
    });
}

function formatarBRL(valor) {
    return Number(valor || 0)
        .toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
        .replace(/\u00a0/g, ' ');
}

// Consulta o pagamento no Mercado Pago usando o token da loja dona do pedido
async function consultarPagamentoMP(mpPaymentId) {
    const rows = await executeQuery(
        `SELECT p.id_pedido, e.mp_access_token
           FROM pedido p
           INNER JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
          WHERE p.mp_payment_id = ?
          LIMIT 1`,
        [String(mpPaymentId)]
    );
    if (rows.length === 0) return { encontrado: false };

    const tokenMP = rows[0].mp_access_token || process.env.MP_ACCESS_TOKEN;
    const consulta = await axios.get(
        `https://api.mercadopago.com/v1/payments/${encodeURIComponent(mpPaymentId)}`,
        { headers: { Authorization: `Bearer ${tokenMP}` } }
    );

    return {
        encontrado: true,
        status: consulta.data.status,
        valor: Number(consulta.data.transaction_amount || 0)
    };
}

// Monta o resumo da notificação direto do que está salvo em pedido / pedido_item
async function montarMensagemNotificacaoPedido(conn, pedido) {
    const itens = await queryConn(
        conn,
        `SELECT i.qtd, o.nome AS nome_produto, i.observacao
           FROM pedido_item i
           INNER JOIN produto o ON o.id_produto = i.id_produto
          WHERE i.id_pedido = ?
          ORDER BY i.id_item`,
        [pedido.id_pedido]
    );

    // No checkout, os adicionais/sem-itens escolhidos ficam em pedido_item.observacao
    const itensResumo = itens.map(i => {
        const linhas = String(i.observacao || '')
            .split(/\r?\n|\s\|\s/)
            .map(l => l.trim())
            .filter(Boolean)
            .map(l => `   - ${l.replace(/^[-+]\s*/, '')}`);
        return [`${parseInt(i.qtd, 10) || 0}x ${i.nome_produto}`, ...linhas].join('\n');
    }).join('\n');

    const retirada = String(pedido.local_consumo || '').toUpperCase() === 'RETIRADA';
    const linhaEndereco = retirada
        ? 'RETIRADA NO LOCAL'
        : `Endereco:\n${pedido.endereco_entrega || ''}` + (pedido.rota ? `\nRota: ${pedido.rota}` : '');

    return (
        `NOVO PEDIDO #${pedido.id_pedido}\n\n` +
        `Cliente: ${pedido.nome_cliente}\n` +
        (pedido.fone_cliente ? `WhatsApp: ${pedido.fone_cliente}\n` : '') +
        `\nItens:\n${itensResumo}\n\n` +
        `Total: ${formatarBRL(pedido.vl_total)}\n` +
        `Pagamento: PIX\n\n` +
        `${linhaEndereco}`
    );
}

// Retorna { encontrado, pago, status, id_pedido, notificacao_criada }
// `pago: true` só sai depois do COMMIT (pedido aberto + notificação garantida).
async function confirmarPixEGerarNotificacao(mpPaymentId) {
    const mp = await consultarPagamentoMP(mpPaymentId);
    if (!mp.encontrado) return { encontrado: false, pago: false };
    if (mp.status !== 'approved') return { encontrado: true, pago: false, status: mp.status };

    const { conn, liberar } = await obterConexaoTransacao();
    try {
        await queryConn(conn, 'START TRANSACTION');

        // Trava a linha do pedido: webhook e polling simultâneos entram em fila aqui
        const peds = await queryConn(
            conn,
            'SELECT * FROM pedido WHERE mp_payment_id = ? LIMIT 1 FOR UPDATE',
            [String(mpPaymentId)]
        );
        if (peds.length === 0) {
            await queryConn(conn, 'ROLLBACK');
            return { encontrado: false, pago: false };
        }
        const pedido = peds[0];

        if (Math.abs(mp.valor - Number(pedido.vl_total)) > 0.01) {
            console.warn(`[PIX] Valor divergente no pedido #${pedido.id_pedido}: MP=${mp.valor} pedido=${pedido.vl_total}`);
            // Pago a MENOR que o pedido: não abre na fila (evita pagar R$ 1 e levar o lanche; a comissão também sairia errada)
            if (mp.valor + 0.01 < Number(pedido.vl_total)) {
                console.error(`[PIX] 🚨 Pedido #${pedido.id_pedido} NÃO liberado: pago ${mp.valor} < total ${pedido.vl_total}. Conferir/estornar no Mercado Pago (payment ${mpPaymentId}).`);
                await queryConn(conn, 'ROLLBACK');
                return { encontrado: true, pago: false, status: 'valor_divergente', id_pedido: pedido.id_pedido };
            }
        }

        // Pedido cancelado (e estornado) pelo estabelecimento: não reabre nem notifica
        if (pedido.status === 'C') {
            await queryConn(conn, 'COMMIT');
            return { encontrado: true, pago: true, status: 'approved', id_pedido: pedido.id_pedido, notificacao_criada: false };
        }

        // a) aprova e abre na fila (só sai de 'W'; nunca mexe em pedido que já andou)
        await queryConn(
            conn,
            `UPDATE pedido
                SET mp_status = 'approved',
                    status = CASE WHEN status = 'W' THEN 'A' ELSE status END
              WHERE id_pedido = ?`,
            [pedido.id_pedido]
        );

        // a2) ledger: o saldo devedor reservado neste Pix passa a CONFIRMADO (nunca derruba a confirmação)
        try {
            await queryConn(
                conn,
                `UPDATE repasse_compensacao
                    SET status = 'CONFIRMADO', id_pedido_pix = ?, dt_confirmacao = NOW()
                  WHERE mp_payment_id = ? AND status = 'RESERVADO'`,
                [pedido.id_pedido, String(mpPaymentId)]
            );
        } catch (e) {
            console.error('[Ledger] Falha ao confirmar compensação do Pix', mpPaymentId, e.message);
        }

        // a2.1) Pix pago DEPOIS de finalizado: a comissão já saiu no application_fee, cancela o débito guardado
        await queryConn(
            conn,
            `UPDATE repasse_lancamento
                SET status = 'CANCELADO', vl_motoboy_aberto = 0, vl_comissao_aberto = 0
              WHERE id_pedido = ? AND status = 'ABERTO'
                AND vl_comissao_aberto = vl_comissao AND vl_motoboy_aberto = vl_taxa_motoboy`,
            [pedido.id_pedido]
        );

        // a3) rede de segurança: garante vl_comissao do pedido (cardápio) e carimba a quitação do saldo abatido neste Pix
        await sincronizarComissaoPedido(pedido.id_pedido, conn);
        try {
            await queryConn(
                conn,
                `UPDATE repasse_lancamento l
                    INNER JOIN repasse_compensacao c ON c.id_lancamento = l.id_lancamento
                    SET l.dt_quitacao = NOW()
                  WHERE c.mp_payment_id = ? AND c.status = 'CONFIRMADO' AND l.status = 'QUITADO'`,
                [String(mpPaymentId)]
            );
        } catch (e) {
            console.error('[Ledger] Falha ao carimbar dt_quitacao do Pix', mpPaymentId, e.message);
        }

        // b) já existe notificação desse pedido?
        const existente = await queryConn(
            conn,
            `SELECT id_notificacao FROM notificacoes
              WHERE id_pedido = ? AND tipo = 'CARDAPIO_DIGITAL' LIMIT 1`,
            [pedido.id_pedido]
        );

        // c) se não existe, o servidor cria (pedido lançado no PDV com Pix pelo WhatsApp NÃO gera notificação:
        //    a atendente já está com o pedido na mão; só o Cardápio Digital precisa desse aviso)
        const ehWhatsAppPdv = String(pedido.session_id || '').startsWith('wa-');
        const origemPdv = (ehWhatsAppPdv || !ehPedidoCardapioDigital(pedido.session_id)) && pedido.id_usuario != null;
        let criada = false;
        if (existente.length === 0 && !origemPdv) {
            const mensagem = await montarMensagemNotificacaoPedido(conn, pedido);
            await queryConn(
                conn,
                `INSERT INTO notificacoes
                    (id_usuario, mensagem, status, dt_criacao, id_estabelecimento, tipo, id_produto, id_pedido)
                 VALUES (0, ?, 'A', NOW(), ?, 'CARDAPIO_DIGITAL', NULL, ?)`,
                [mensagem, pedido.id_estabelecimento, pedido.id_pedido]
            );
            criada = true;
        }

        await queryConn(conn, 'COMMIT');
        return { encontrado: true, pago: true, status: 'approved', id_pedido: pedido.id_pedido, notificacao_criada: criada };
    } catch (err) {
        try { await queryConn(conn, 'ROLLBACK'); } catch (e) { /* ignora */ }
        throw err;
    } finally {
        liberar();
    }
}

// 2. ROTA PARA CONSULTAR STATUS DO PIX (polling do checkout) — confirma e notifica no servidor
app.get("/pix/status/:payment_id", async function (req, res) {
    const payment_id = req.params.payment_id;

    if (!payment_id || payment_id === "null" || payment_id === "undefined") {
        return res.status(400).json({ error: "ID de pagamento inválido." });
    }

    try {
        const r = await confirmarPixEGerarNotificacao(payment_id);

        if (!r.encontrado) {
            return res.status(404).json({ pago: false, error: "Pedido não encontrado para este pagamento." });
        }

        return res.status(200).json({
            mp_payment_id: payment_id,
            status: r.status,
            pago: r.pago
        });
    } catch (error) {
        console.error("Erro ao confirmar Pix:", error.response?.data || error.message);
        return res.status(500).json({ error: "Erro ao consultar status no Mercado Pago." });
    }
});

// WEBHOOK do Mercado Pago: nunca confia no corpo, só pega o id e confirma na API do MP
app.post("/pix/webhook", async function (req, res) {
    try {
        const tipo = req.body?.type || req.query?.type || req.query?.topic;
        const mpPaymentId = req.body?.data?.id || req.query?.["data.id"] || req.query?.id;

        if ((tipo && tipo !== 'payment') || !mpPaymentId) {
            return res.sendStatus(200);
        }

        // Pagamento de REPASSE DO MOTOBOY (cobrança criada em /motoboys/repasses-pendentes)? Trata aqui e encerra.
        const rr = await tratarWebhookRepasseMotoboy(String(mpPaymentId));
        if (rr.tratado) return res.sendStatus(200);

        const r = await confirmarPixEGerarNotificacao(String(mpPaymentId));

        if (!r.encontrado) {
            // webhook chegou antes do pedido ser gravado: erro para o Mercado Pago reenviar
            console.warn(`[PIX webhook] pagamento ${mpPaymentId} ainda sem pedido; aguardando reenvio`);
            return res.sendStatus(500);
        }

        return res.sendStatus(200);
    } catch (error) {
        console.error("[PIX webhook] erro:", error.response?.data || error.message);
        return res.sendStatus(500); // MP reenvia
    }
});

// RESGATE: reprocessa pedidos com Pix que ainda não têm notificação (ex.: #13894)
// POST /pix/reprocessar-pendentes            -> todos os pendentes da loja logada (últimos 7 dias)
// POST /pix/reprocessar-pendentes {id_pedido} -> só um
app.post("/pix/reprocessar-pendentes", token.ValidateJWT, async function (req, res) {
    try {
        const id_estabelecimento = req.id_estabelecimento;
        const { id_pedido } = req.body || {};

        const params = [id_estabelecimento];
        let filtro = '';
        if (id_pedido) {
            filtro = 'AND p.id_pedido = ?';
            params.push(id_pedido);
        }

        const pendentes = await executeQuery(
            `SELECT p.id_pedido, p.mp_payment_id
               FROM pedido p
              WHERE p.id_estabelecimento = ?
                AND p.mp_payment_id IS NOT NULL
                AND p.status <> 'C'
                AND p.dt_pedido >= DATE_SUB(NOW(), INTERVAL 7 DAY)
                AND NOT EXISTS (
                    SELECT 1 FROM notificacoes n
                     WHERE n.id_pedido = p.id_pedido AND n.tipo = 'CARDAPIO_DIGITAL'
                )
                ${filtro}
              ORDER BY p.id_pedido`,
            params
        );

        const resultado = [];
        for (const p of pendentes) {
            try {
                const r = await confirmarPixEGerarNotificacao(String(p.mp_payment_id));
                resultado.push({ id_pedido: p.id_pedido, pago: r.pago, status: r.status, notificacao_criada: !!r.notificacao_criada });
            } catch (e) {
                resultado.push({ id_pedido: p.id_pedido, erro: e.message });
            }
        }

        return res.json({ verificados: pendentes.length, resultado });
    } catch (error) {
        console.error("Erro ao reprocessar Pix pendentes:", error);
        return res.status(500).json({ error: "Erro ao reprocessar pedidos pendentes." });
    }
});

app.post("/pix/reembolsar", async function (req, res) {
    const { id_pedido } = req.body;

    // 1. Busca os dados do pedido junto com o token da loja dona dele
    const sqlSelect = `
        SELECT p.mp_payment_id, p.status, p.forma_pagamento, e.mp_access_token 
        FROM pedido p
        INNER JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
        WHERE p.id_pedido = ?`;
    
    db.query(sqlSelect, [id_pedido], async (err, result) => {
        if (err || result.length === 0) {
            return res.status(404).json({ error: "Pedido não localizado." });
        }

        const pedido = result[0];

        if (!pedido.mp_payment_id || !pedido.forma_pagamento.includes("PIX")) {
            return res.status(400).json({ error: "Este pedido não possui um pagamento Pix online associado para estornar." });
        }

        // Pega o token da loja ou o do .env como fallback
        const tokenMP = pedido.mp_access_token || process.env.MP_ACCESS_TOKEN;

        try {
            // 2. Chama a API de estorno do Mercado Pago com a chave da loja
            const responseMP = await axios.post(
                `https://api.mercadopago.com/v1/payments/${pedido.mp_payment_id}/refunds`,
                {}, 
                {
                    headers: {
                        'Authorization': `Bearer ${tokenMP}`,
                        'X-Idempotency-Key': `refund-pedido-${id_pedido}`
                    }
                }
            );

            // 3. Atualiza o status do pedido no banco para Cancelado (C)
            const sqlUpdate = "UPDATE pedido SET status = 'C' WHERE id_pedido = ?";
            db.query(sqlUpdate, [id_pedido]);

            // Ledger: o Pix voltou ao cliente, então o saldo que ele havia abatido volta ao débito
            liberarCompensacoes({ mpPaymentId: String(pedido.mp_payment_id) })
                .catch(e => console.error('[Ledger] Falha ao liberar compensação no reembolso:', e.message));

            return res.status(200).json({
                sucesso: true,
                mensagem: "Pix reembolsado com sucesso para o cliente!",
                detalhes: responseMP.data
            });

        } catch (error) {
            console.error("Erro ao estornar Pix no Mercado Pago:", error.response?.data || error.message);
            return res.status(500).json({ 
                error: "Erro ao processar o reembolso no Mercado Pago.",
                detalhe: error.response?.data || error.message 
            });
        }
    });
});


async function recalcularEstoqueProduto(id_produto, id_estabelecimento) {
    const sql = `
        SELECT T.qtd_consumida, I.qtd_atual, P.unidade_medida
        FROM produto_ficha_tecnica T
        JOIN insumo I ON T.id_insumo = I.id_insumo
        JOIN produto P ON P.id_produto = T.id_produto
        WHERE T.id_produto = ? AND P.id_estabelecimento = ?
    `;

    const rows = await executeQuery(sql, [id_produto, id_estabelecimento]);
    if (rows.length === 0) {
        await executeQuery("UPDATE produto SET qtd = 0 WHERE id_produto = ?", [id_produto]);
        return 0;
    }

    const capacidades = rows.map(item => {
        const estoque = Math.max(0, parseFloat(item.qtd_atual) || 0);
        const consome = parseFloat(item.qtd_consumida) || 0;
        return consome > 0 ? estoque / consome : 999999;
    });

    let estoqueReal = Math.min(...capacidades);
    estoqueReal = rows[0].unidade_medida === 'UN' ? Math.floor(estoqueReal) : parseFloat(estoqueReal.toFixed(3));

    estoqueReal = Math.max(0, Number(estoqueReal) || 0);
    await executeQuery("UPDATE produto SET qtd = ? WHERE id_produto = ?", [estoqueReal, id_produto]);
    return estoqueReal;
}

// =====================================================================
// ROTAS DE CONFIGURAÇÃO DE TAXAS E ZONAS DO MOTOBOY
// =====================================================================

const FATOR_ROTA = 1.0; // distância em linha reta x ruas reais. Ex: 1.25 para compensar curvas
const FATOR_CURVA_FALLBACK = 1.35;   // usado quando o OSRM falha: Haversine x 1.35 (estradas/ruas)
const TAXA_BASE_FORA_ZONA = 5.0;     // taxa de saída fora das zonas (mesmo valor da zona local)
const FRETE_KM_ARREDONDAR_PARA = 1;  // frete por km é arredondado para o real mais próximo (R$ 12,07 -> R$ 12,00)
const OSRM_URL = "https://router.project-osrm.org/route/v1/driving";
const OSRM_TIMEOUT_MS = 3000;

function haversineMetros(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 +
              Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.asin(Math.sqrt(a));
}

// Distância real por rua (OSRM). Se falhar/demorar mais de 3s, usa Haversine x 1.35.
async function distanciaRotaKm(latA, lngA, latB, lngB) {
    const retaKm = haversineMetros(latA, lngA, latB, lngB) / 1000;
    try {
        const url = `${OSRM_URL}/${lngA},${latA};${lngB},${latB}?overview=false`;
        const r = await axios.get(url, { timeout: OSRM_TIMEOUT_MS });
        const metros = r.data && r.data.routes && r.data.routes[0] ? Number(r.data.routes[0].distance) : NaN;
        if (r.data && r.data.code === "Ok" && Number.isFinite(metros) && metros > 0) {
            // rota por rua nunca é menor que a linha reta
            return { km: Math.max(metros / 1000, retaKm), fonte: "osrm" };
        }
    } catch (e) {
        console.warn("OSRM indisponível, usando fallback Haversine x " + FATOR_CURVA_FALLBACK + ":", e.message);
    }
    return { km: retaKm * FATOR_CURVA_FALLBACK, fonte: "haversine_x" + FATOR_CURVA_FALLBACK };
}

const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
const round2 = (n) => Math.round(n * 100) / 100;

async function getMotoristaDoToken(req) {
    const r = await executeQuery(
        "SELECT * FROM motorista WHERE id_usuario = ? LIMIT 1", [req.id_usuario]
    );
    return r[0] || null;
}

function validarZona(b) {
    const lat = num(b.latitude), lng = num(b.longitude);
    const raio = parseInt(b.raio_metros, 10), valor = num(b.valor);
    if (lat === null || lng === null || lat < -90 || lat > 90 || lng < -180 || lng > 180)
        return "Coordenadas inválidas.";
    if (!Number.isInteger(raio) || raio < 100 || raio > 30000)
        return "Raio deve estar entre 100 m e 30 km.";
    if (valor === null || isNaN(valor) || valor < 1)
        return "Valor mínimo da zona é R$ 1,00.";
    return null;
}

// Regra única de cálculo (usada pelo cardápio)
async function calcularFrete(m, zonas, estab, lat, lng) {
    const distKm = (haversineMetros(Number(estab.latitude), Number(estab.longitude), lat, lng) / 1000) * FATOR_ROTA;

    const porKm = (v) => round2(distKm * Number(v || 0));

    if (m.usa_zonas) {
        const hit = zonas
            .filter(z => haversineMetros(Number(z.latitude), Number(z.longitude), lat, lng) <= z.raio_metros)
            .sort((a, b) => a.raio_metros - b.raio_metros || a.valor - b.valor)[0];
        if (hit) return { valor: round2(Number(hit.valor)), origem: "zona", zona: hit.nome_zona || `Zona #${hit.id_zona}`, distancia_km: round2(distKm) };
        if (m.fallback_modo === "KM") {
            // Fora das zonas: taxa base + (distância real por rua x valor/km)
            const precoKm = num(m.fallback_valor) > 0 ? Number(m.fallback_valor) : Number(estab.preco_km || 0);
            const rota = await distanciaRotaKm(Number(estab.latitude), Number(estab.longitude), lat, lng);
            const v = round2(Math.round((TAXA_BASE_FORA_ZONA + rota.km * precoKm) / FRETE_KM_ARREDONDAR_PARA) * FRETE_KM_ARREDONDAR_PARA);
            return {
                valor: v, origem: "fallback_km", zona: null,
                distancia_km: round2(rota.km), distancia_fonte: rota.fonte,
                taxa_base: TAXA_BASE_FORA_ZONA, valor_km: precoKm
            };
        }
        return { valor: round2(Number(m.fallback_valor || 0)), origem: "fallback_fixo", zona: null, distancia_km: round2(distKm) };
    }
    if (m.modo_cobranca === "FIXO")
        return { valor: round2(Number(m.valor_fixo || 0)), origem: "fixo", zona: null, distancia_km: round2(distKm) };
    return { valor: porKm(m.valor_km), origem: "km", zona: null, distancia_km: round2(distKm) };
}

// ---------- GET configuração + zonas (tela do motoboy) ----------
// ---------- GET configuração + zonas (tela do motoboy) ----------
app.get("/motoboy/config", token.ValidateJWT, async function (req, res) {
    try {
        const m = await getMotoristaDoToken(req);
        if (!m) return res.status(404).json({ error: "Motorista não encontrado." });

        const estab = await executeQuery(
            "SELECT nome, latitude, longitude FROM estabelecimento WHERE id_estabelecimento = ?",
            [req.id_estabelecimento]
        );
        const zonas = await executeQuery(
            "SELECT id_zona, nome_zona, latitude, longitude, raio_metros, valor, ativo FROM motorista_rota_zona WHERE id_motorista = ? AND ativo = 1 ORDER BY id_zona",
            [m.id_motorista]
        );
        return res.status(200).json({
            config: {
                telefone: m.telefone || "",
                modo_cobranca: m.modo_cobranca, valor_km: m.valor_km, valor_fixo: m.valor_fixo,
                usa_zonas: !!m.usa_zonas, fallback_modo: m.fallback_modo, fallback_valor: m.fallback_valor
            },
            estabelecimento: estab[0] || null,
            zonas
        });
    } catch (e) { return res.status(500).json({ error: e.message }); }
});

// ---------- PUT configuração ----------
app.put("/motoboy/config", token.ValidateJWT, async function (req, res) {
    try {
        const m = await getMotoristaDoToken(req);
        if (!m) return res.status(404).json({ error: "Motorista não encontrado." });

        const { telefone, modo_cobranca, valor_km, valor_fixo, usa_zonas, fallback_modo, fallback_valor } = req.body;
        if (!["KM", "FIXO"].includes(modo_cobranca)) return res.status(400).json({ error: "modo_cobranca inválido." });
        if (!["KM", "FIXO"].includes(fallback_modo)) return res.status(400).json({ error: "fallback_modo inválido." });

        if (usa_zonas) {
            if (num(fallback_valor) === null || num(fallback_valor) <= 0)
                return res.status(400).json({ error: "Informe o valor de contingência (fora das zonas)." });
            const qtd = await executeQuery("SELECT COUNT(*) AS n FROM motorista_rota_zona WHERE id_motorista = ? AND ativo = 1", [m.id_motorista]);
            if (qtd[0].n === 0) return res.status(400).json({ error: "Cadastre ao menos uma zona ou desative o modo por zonas." });
        } else if (modo_cobranca === "KM" && !(num(valor_km) > 0)) {
            return res.status(400).json({ error: "Informe o valor por km." });
        } else if (modo_cobranca === "FIXO" && !(num(valor_fixo) >= 1)) {
            return res.status(400).json({ error: "Valor fixo mínimo é R$ 1,00." });
        }

        const telLimpo = telefone ? String(telefone).replace(/\D/g, "").slice(0, 20) : m.telefone;

        await executeQuery(
            `UPDATE motorista SET telefone = ?, modo_cobranca = ?, valor_km = ?, valor_fixo = ?, usa_zonas = ?,
             fallback_modo = ?, fallback_valor = ? WHERE id_motorista = ?`,
            [telLimpo || null, modo_cobranca, num(valor_km), num(valor_fixo), usa_zonas ? 1 : 0, fallback_modo, num(fallback_valor), m.id_motorista]
        );
        return res.status(200).json({ message: "Configuração salva com sucesso!" });
    } catch (e) { return res.status(500).json({ error: e.message }); }
});


// ---------- POST zona ----------
app.post("/motoboy/zonas", token.ValidateJWT, async function (req, res) {
    try {
        const m = await getMotoristaDoToken(req);
        if (!m) return res.status(404).json({ error: "Motorista não encontrado." });
        const erro = validarZona(req.body);
        if (erro) return res.status(400).json({ error: erro });

        const { nome_zona, latitude, longitude, raio_metros, valor } = req.body;
        const r = await executeQuery(
            `INSERT INTO motorista_rota_zona (id_motorista, nome_zona, latitude, longitude, raio_metros, valor)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [m.id_motorista, (nome_zona || "").trim().slice(0, 60) || null, latitude, longitude, parseInt(raio_metros, 10), valor]
        );
        return res.status(201).json({ id_zona: r.insertId, message: "Zona adicionada!" });
    } catch (e) { return res.status(500).json({ error: e.message }); }
});

// ---------- PUT zona ----------
app.put("/motoboy/zonas/:id", token.ValidateJWT, async function (req, res) {
    try {
        const m = await getMotoristaDoToken(req);
        if (!m) return res.status(404).json({ error: "Motorista não encontrado." });
        const erro = validarZona(req.body);
        if (erro) return res.status(400).json({ error: erro });

        const { nome_zona, latitude, longitude, raio_metros, valor } = req.body;
        const r = await executeQuery(
            `UPDATE motorista_rota_zona SET nome_zona = ?, latitude = ?, longitude = ?, raio_metros = ?, valor = ?
             WHERE id_zona = ? AND id_motorista = ?`,
            [(nome_zona || "").trim().slice(0, 60) || null, latitude, longitude, parseInt(raio_metros, 10), valor, req.params.id, m.id_motorista]
        );
        if (r.affectedRows === 0) return res.status(404).json({ error: "Zona não encontrada." });
        return res.status(200).json({ message: "Zona atualizada!" });
    } catch (e) { return res.status(500).json({ error: e.message }); }
});

// ---------- DELETE zona ----------
app.delete("/motoboy/zonas/:id", token.ValidateJWT, async function (req, res) {
    try {
        const m = await getMotoristaDoToken(req);
        if (!m) return res.status(404).json({ error: "Motorista não encontrado." });
        const r = await executeQuery(
            "DELETE FROM motorista_rota_zona WHERE id_zona = ? AND id_motorista = ?",
            [req.params.id, m.id_motorista]
        );
        if (r.affectedRows === 0) return res.status(404).json({ error: "Zona não encontrada." });
        return res.status(200).json({ message: "Zona removida!" });
    } catch (e) { return res.status(500).json({ error: e.message }); }
});

// ---------- Frete: núcleo reutilizável (rota pública + validação do pedido) ----------
const FRETE_MINIMO = 5.00;

async function calcularFretePorSlug(slug, lat, lng) {
    const calc = await calcularFreteSemPiso(slug, lat, lng);
    return { ...calc, valor: round2(Math.max(FRETE_MINIMO, Number(calc.valor) || 0)) };
}

async function calcularFreteSemPiso(slug, lat, lng) {
    const erro = (status, msg) => { const e = new Error(msg); e.status = status; return e; };

    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180)
        throw erro(400, "lat e lng obrigatórios.");

    const est = await executeQuery(
        "SELECT id_estabelecimento, latitude, longitude, taxa_base, preco_km FROM estabelecimento WHERE LOWER(TRIM(slug)) = ?",
        [normalizarSlug(slug)]
    );
    if (est.length === 0) throw erro(404, "Estabelecimento não encontrado.");
    const estab = est[0];

    // motoboy ativo: online primeiro; senão o mais recente
    const mots = await executeQuery(
        `SELECT * FROM motorista WHERE id_estabelecimento = ?
         ORDER BY (status_trabalho = 'online') DESC, id_motorista DESC LIMIT 1`,
        [estab.id_estabelecimento]
    );
    const m = mots[0];
    const motoboyConfigurado = m && (m.usa_zonas || (m.modo_cobranca === "KM" ? num(m.valor_km) > 0 : num(m.valor_fixo) >= 0 && m.valor_fixo !== null));

    if (!motoboyConfigurado) {
        // compatibilidade: regra antiga do estabelecimento (taxa_base + preco_km)
        if (estab.latitude === null || estab.longitude === null)
            throw erro(422, "Estabelecimento sem coordenadas cadastradas.");
        const rota = await distanciaRotaKm(Number(estab.latitude), Number(estab.longitude), lat, lng);
        const v = round2(Number(estab.taxa_base || 0) + rota.km * Number(estab.preco_km || 0));
        return { valor: v, origem: "estabelecimento", zona: null, distancia_km: round2(rota.km), distancia_fonte: rota.fonte };
    }

    const zonas = m.usa_zonas
        ? await executeQuery("SELECT * FROM motorista_rota_zona WHERE id_motorista = ? AND ativo = 1", [m.id_motorista])
        : [];
    return await calcularFrete(m, zonas, estab, lat, lng);
}

// ---------- PÚBLICO: frete para o cardápio digital ----------
// GET /cardapio_digital/:slug/frete?lat=-23.81&lng=-47.72
app.get("/cardapio_digital/:slug/frete", async function (req, res) {
    try {
        const lat = parseFloat(req.query.lat), lng = parseFloat(req.query.lng);
        return res.status(200).json(await calcularFretePorSlug(req.params.slug, lat, lng));
    } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
});

// ---------- ANTIFRAUDE DA ENTREGA (usado por /pix/gerar e /pedidos/publico) ----------
// Regras: o servidor NUNCA confia no frete enviado pelo navegador. Ele recalcula o frete pelas
// coordenadas do pino e confere se a cidade/UF digitadas batem com o lugar onde o pino está.
const NOMINATIM_REVERSE_URL = "https://nominatim.openstreetmap.org/reverse";
const cacheCidadePino = new Map(); // "lat,lng" -> { nomes:[...], uf:"SP" }

function normalizarTexto(t) {
    return String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

// Devolve { nomes, uf } do local do pino, ou null se o serviço de mapas estiver fora do ar.
async function cidadeDoPino(lat, lng) {
    const chave = `${lat.toFixed(4)},${lng.toFixed(4)}`;
    if (cacheCidadePino.has(chave)) return cacheCidadePino.get(chave);
    try {
        const r = await axios.get(NOMINATIM_REVERSE_URL, {
            params: { format: "jsonv2", lat, lon: lng, addressdetails: 1, zoom: 14, "accept-language": "pt-BR" },
            headers: { "User-Agent": "99Burger-Checkout/1.0" },
            timeout: 4000
        });
        const a = r.data && r.data.address;
        if (!a) return null;
        const nomes = [a.city, a.town, a.village, a.municipality, a.city_district]
            .filter(Boolean).map(normalizarTexto).filter(Boolean);
        if (nomes.length === 0) return null;
        const iso = String(a["ISO3166-2-lvl4"] || "");
        const res = { nomes, uf: iso.startsWith("BR-") ? iso.slice(3) : "" };
        if (cacheCidadePino.size > 500) cacheCidadePino.clear();
        cacheCidadePino.set(chave, res);
        return res;
    } catch (e) {
        console.warn("[Entrega] Reverse geocode indisponível:", e.message);
        return null;
    }
}

function pedidoEhEntrega(p) {
    const local = String(p.local_consumo || "DELIVERY").trim().toUpperCase();
    return !["RETIRADA", "MESA"].includes(local) || Number(p.vl_entrega) > 0;
}

// Substitua a função validarEntregaPublica existente por esta:
async function validarEntregaPublica(slug, p) {
    const erro = (status, msg) => { const e = new Error(msg); e.status = status; return e; };

    const lat = parseFloat(p.lat_entrega), lng = parseFloat(p.lng_entrega);
    if (!Number.isFinite(lat) || !Number.isFinite(lng))
        throw erro(400, "Localização da entrega obrigatória. Confira o endereço ou use \"Buscar minha localização\" antes de finalizar.");

    const estRows = await executeQuery(
        "SELECT latitude, longitude FROM estabelecimento WHERE LOWER(TRIM(slug)) = ? LIMIT 1",
        [normalizarSlug(slug)]
    );
    if (estRows.length > 0 && estRows[0].latitude && estRows[0].longitude) {
        const distLoja = haversineMetros(Number(estRows[0].latitude), Number(estRows[0].longitude), lat, lng);
        if (distLoja < 15) {
            throw erro(400, "O endereço informado é o da lanchonete. Confira o endereço de entrega ou use \"Buscar minha localização\" no local da entrega.");
        }
    }

    const modoEntrega = String(p.modo_entrega || "pino").trim().toLowerCase();

    // Caso o cliente tenha marcado "Não estou no local da entrega", valida se o pino bate com o endereço digitado
    if (modoEntrega === "endereco_terceiro") {
        const enderecoTexto = String(p.endereco_entrega || "").split("|")[0].trim();
        const cidadeDigitada = normalizarTexto(p.cidade_entrega);
        const ufDigitada = String(p.uf_entrega || "").trim().toUpperCase();
        if (!enderecoTexto || !cidadeDigitada || !ufDigitada) {
            throw erro(400, "Preencha rua, número, bairro, cidade e UF da entrega.");
        }

        try {
            const q = `${enderecoTexto}, Brasil`;
            const r = await axios.get("https://nominatim.openstreetmap.org/search", {
                params: { format: "jsonv2", countrycodes: "br", limit: 1, q },
                headers: { "User-Agent": "99Burger-Checkout/1.0" },
                timeout: 5000
            });
            if (Array.isArray(r.data) && r.data.length > 0) {
                const latGeo = parseFloat(r.data[0].lat);
                const lngGeo = parseFloat(r.data[0].lon);
                const desvioMetros = haversineMetros(lat, lng, latGeo, lngGeo);
                if (desvioMetros > 1500) {
                    throw erro(422, "O endereço digitado não confere com a localização calculada. Confira a rua e o número.");
                }
            }
        } catch (geoErr) {
            if (geoErr.status) throw geoErr;
            console.warn("[Entrega] Falha ao revalidar endereço terceiro:", geoErr.message);
        }
    }

    // 1) recalcula o frete no servidor
    const calc = await calcularFretePorSlug(slug, lat, lng);
    const freteServidor = round2(Math.max(FRETE_MINIMO, Number(calc.valor) || 0));
    const freteInformado = round2(Number(p.vl_entrega) || 0);
    if (Math.abs(freteServidor - freteInformado) > 0.01) {
        console.warn(`[Entrega] Frete divergente (${slug}): informado ${freteInformado} x servidor ${freteServidor} | pino ${lat},${lng}`);
        throw erro(409, `A taxa de entrega para o endereço informado é R$ ${freteServidor.toFixed(2).replace(".", ",")}. Confira o endereço ou use "Buscar minha localização" e tente de novo.`);
    }

    // 2) a cidade/UF digitadas precisam bater com o lugar do pino
    const cidadeDigitada = normalizarTexto(p.cidade_entrega);
    const ufDigitada = String(p.uf_entrega || "").trim().toUpperCase();
    if (!cidadeDigitada) throw erro(400, "Informe a cidade da entrega.");

    const doPino = await cidadeDoPino(lat, lng);
    if (doPino) {
        const cidadeBate = doPino.nomes.some(n => n === cidadeDigitada || n.includes(cidadeDigitada) || cidadeDigitada.includes(n));
        const ufBate = !doPino.uf || !ufDigitada || doPino.uf === ufDigitada;
        if (!cidadeBate || !ufBate) {
            console.warn(`[Entrega] Endereço x pino divergentes (${slug}): digitado "${p.cidade_entrega}/${ufDigitada}" | pino em "${doPino.nomes[0]}/${doPino.uf}"`);
            throw erro(422, `A cidade digitada (${p.cidade_entrega}) não confere com a localização encontrada (${doPino.nomes[0]}). Confira a cidade e o endereço ou use "Buscar minha localização".`);
        }
    }

    return { frete: freteServidor, lat, lng, rota: `https://www.google.com/maps?q=${lat},${lng}`, distancia_km: calc.distancia_km };
}

// =====================================================================
// COLE NO index.js (junto dos outros endpoints, antes do app.listen)
// Autocomplete de endereço. Público: serve tela do motoboy e cardápio digital.
// Usa o Photon (OpenStreetMap, feito para busca enquanto digita) através do
// próprio backend, assim dá para ter cache, limite de uso e trocar de provedor
// sem mexer no frontend.
// =====================================================================

const GEO_URL = "https://photon.komoot.io/api/";
const GEO_TTL_MS = 10 * 60 * 1000;      // cache de 10 min
const geoCache = new Map();              // chave -> { t, data }
const geoHits = new Map();               // ip -> [timestamps]

function geoLimiteExcedido(ip) {
    const agora = Date.now();
    const lista = (geoHits.get(ip) || []).filter((t) => agora - t < 60000);
    lista.push(agora);
    geoHits.set(ip, lista);
    return lista.length > 40;            // 40 buscas por minuto por IP
}

function geoFormatar(f) {
    const p = f.properties || {};
    const [lng, lat] = f.geometry.coordinates;
    const rua = p.street ? [p.street, p.housenumber].filter(Boolean).join(", ") : null;
    const bairro = p.district || p.suburb || p.locality || null;
    const cidade = p.city || p.town || p.village || p.county || null;
    const principal = p.name || rua || bairro || cidade;
    const secundario = [p.name ? rua : null, bairro, cidade, p.state]
        .filter((x) => x && x !== principal)
        .join(", ");
    return {
        principal, secundario, bairro,
        label: secundario ? `${principal}, ${secundario}` : principal,
        lat, lng,
    };
}

// GET /geocode/buscar?q=rua das flores&lat=-23.81&lng=-47.71
app.get("/geocode/buscar", async function (req, res) {
    try {
        const q = String(req.query.q || "").trim().slice(0, 120);
        if (q.length < 3) return res.status(200).json([]);

        const ip = (req.headers["x-forwarded-for"] || req.ip || "").toString().split(",")[0].trim();
        if (geoLimiteExcedido(ip)) return res.status(429).json({ error: "Muitas buscas. Aguarde um instante." });

        const lat = parseFloat(req.query.lat), lng = parseFloat(req.query.lng);
        const temBias = !isNaN(lat) && !isNaN(lng);

        const chave = `${q.toLowerCase()}|${temBias ? lat.toFixed(2) + "," + lng.toFixed(2) : ""}`;
        const cacheado = geoCache.get(chave);
        if (cacheado && Date.now() - cacheado.t < GEO_TTL_MS) return res.status(200).json(cacheado.data);

        const params = { q, limit: 10 };
        if (temBias) { params.lat = lat; params.lon = lng; }

        const r = await axios.get(GEO_URL, {
            params, timeout: 5000,
            headers: { "User-Agent": "99Burger/1.0 (contato do estabelecimento)" },
        });

        const vistos = new Set();
        const lista = (r.data.features || [])
            .filter((f) => (f.properties || {}).countrycode === "BR")
            .map(geoFormatar)
            .filter((s) => s.principal && !vistos.has(s.label) && vistos.add(s.label))
            .slice(0, 6);

        if (geoCache.size > 500) geoCache.clear();
        geoCache.set(chave, { t: Date.now(), data: lista });
        return res.status(200).json(lista);
    } catch (e) {
        return res.status(502).json({ error: "Serviço de busca indisponível." });
    }
});

// ---------- GET motoboy online do estabelecimento (público, pelo slug) ----------
app.get("/cardapio_digital/:slug/motoboy-ativo", async function (req, res) {
    try {
        const rows = await executeQuery(
            `SELECT u.nome, m.telefone
             FROM motorista m
             INNER JOIN usuario u ON u.id_usuario = m.id_usuario
             INNER JOIN estabelecimento e ON e.id_estabelecimento = m.id_estabelecimento
             WHERE e.slug = ?
               AND m.status_trabalho = 'online'
               AND m.telefone IS NOT NULL
               AND TRIM(m.telefone) <> ''
             ORDER BY m.id_motorista DESC
             LIMIT 1`,
            [req.params.slug]
        );

        res.set("Cache-Control", "no-store");

        if (rows.length === 0) return res.status(200).json({ online: false });

        const primeiroNome = String(rows[0].nome || "").trim().split(/\s+/)[0];
        if (!primeiroNome) return res.status(200).json({ online: false });

        return res.status(200).json({
            online: true,
            primeiro_nome: primeiroNome,
            telefone: String(rows[0].telefone).trim()
        });
    } catch (e) {
        return res.status(500).json({ error: e.message });
    }
});



// ===================================================================================
// REPASSE AUTOMÁTICO AO MOTOBOY (vl_entrega menos desconto padrão de 2%, Pix via Mercado Pago Payouts)
//
// A cada 5 min a rotina olha cada estabelecimento ativo com mp_access_token da própria loja.
// Só repassa DEPOIS do fechamento do turno (tabela estabelecimento_horario, no fuso da loja) e antes da próxima abertura.
// Pedidos elegíveis: status 'F', vl_entrega > 0, id_repasse_motoboy IS NULL, dt_pedido >= data de corte.
// Agrupa por id_motorista, grava motoboy_repasse 'PROCESSANDO' + marca os pedidos numa transação
// ANTES de chamar a API externa (impede pagamento duplicado).
//
// Variáveis de ambiente (todas opcionais):
//   REPASSE_MOTOBOY_AUTO=false              desliga a rotina agendada (a rota manual continua funcionando)
//   REPASSE_MOTOBOY_LOJAS_TOKEN_PLATAFORMA=1,2  ids de lojas autorizadas a pagar com o MP_ACCESS_TOKEN da plataforma (padrão: nenhuma)
//   REPASSE_MOTOBOY_DATA_INICIO=YYYY-MM-DD  data de corte (padrão: 00:00 de ontem no fuso da loja)
//   REPASSE_MOTOBOY_RETRY_MIN=60            espera (min) antes de tentar de novo um motoboy que falhou
//   REPASSE_MOTOBOY_DESCONTO_PERCENTUAL=2   desconto (%) sobre o total das taxas de entrega (valor_bruto); 0 = sem desconto
//   REPASSE_MOTOBOY_MODO=cobranca           'cobranca' (padrão): cria uma cobrança Pix oficial do Mercado Pago por repasse; quando o webhook
//                                           confirma (approved) o servidor grava mp_payment_id e envia o líquido ao motoboy. NÃO há baixa manual.
//                                           'auto' (legado): paga direto pelo Payouts da conta da loja, sem cobrança. 'manual' virou 'cobranca'.
//                                           Detalhes do fluxo: bloco "PAGAMENTO DO REPASSE 100% AUTOMÁTICO" mais abaixo.
//   MP_CLIENT_ID / MP_CLIENT_SECRET         renovação do token OAuth da loja (usa estabelecimento.mp_refresh_token)
//   MP_PAYOUT_NOTIFICATION_URL              notification_url enviada no Payout (opcional)
//   MP_PAYOUT_PRIVATE_KEY                   chave privada PEM (RSA ou EC) para assinar o corpo do Payout (opcional).
//                                           Só use se o MP continuar exigindo assinatura mesmo com X-Enforce-Signature: false.
//                                           No Render pode colar o PEM com quebras reais ou com \n literais.
// ===================================================================================
const REPASSE_MOTOBOY_INTERVALO_MS = 5 * 60 * 1000;

// Modo do repasse: 'cobranca' (padrão) = cobrança Pix do Mercado Pago + webhook | 'auto' (legado) = Payouts direto da conta da loja.
// 'manual' (baixa sem comprovante) foi removido e é tratado como 'cobranca'.
const REPASSE_MOTOBOY_MODO = String(process.env.REPASSE_MOTOBOY_MODO || 'cobranca').toLowerCase();
// Se o Mercado Pago recusar a assinatura do Payout no modo 'auto', cai para 'cobranca' até o próximo restart
let repasseAssinaturaInvalida = false;
function modoRepasse() {
    return (REPASSE_MOTOBOY_MODO === 'auto' && !repasseAssinaturaInvalida) ? 'auto' : 'cobranca';
}

// Desconto padrão sobre o total das taxas de entrega (valor_bruto) de cada repasse.
// Padrão 2%; pode ser alterado no Render pela variável REPASSE_MOTOBOY_DESCONTO_PERCENTUAL, sem mexer no código.
const REPASSE_MOTOBOY_DESCONTO_PERCENTUAL = Number(process.env.REPASSE_MOTOBOY_DESCONTO_PERCENTUAL ?? 2);
// Proteção: valor inválido na variável (texto, negativo, acima de 100) nunca pode gerar pagamento errado.
const REPASSE_MOTOBOY_DESCONTO_VALIDO = Number.isFinite(REPASSE_MOTOBOY_DESCONTO_PERCENTUAL)
    && REPASSE_MOTOBOY_DESCONTO_PERCENTUAL >= 0 && REPASSE_MOTOBOY_DESCONTO_PERCENTUAL <= 100;
if (!REPASSE_MOTOBOY_DESCONTO_VALIDO) {
    console.error(`[RepasseMotoboy] REPASSE_MOTOBOY_DESCONTO_PERCENTUAL inválido ("${process.env.REPASSE_MOTOBOY_DESCONTO_PERCENTUAL}"): repasses automáticos serão BLOQUEADOS até corrigir (use um número entre 0 e 100).`);
}
const REPASSE_MOTOBOY_RETRY_MS = (Number(process.env.REPASSE_MOTOBOY_RETRY_MIN) > 0
    ? Number(process.env.REPASSE_MOTOBOY_RETRY_MIN) : 60) * 60 * 1000;

let repasseMotoboyEmExecucao = false;            // trava anti-sobreposição
const repasseMotoboyUltimaFalha = new Map();      // "idEstab:idMotorista" -> timestamp (evita martelar a API a cada 5 min)
const cacheColunas = new Map();

async function obterColunas(tabela) {
    if (cacheColunas.has(tabela)) return cacheColunas.get(tabela);
    const rows = await executeQuery(`SHOW COLUMNS FROM \`${tabela}\``);
    const set = new Set(rows.map(r => r.Field));
    cacheColunas.set(tabela, set);
    return set;
}

function pad2(n) { return String(n).padStart(2, '0'); }
function formatarDataUTC(d) { return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`; }

// "Agora" no fuso da loja (fuso_horario_cidade, padrão -3). Usa os getters UTC do Date deslocado.
function agoraNoFuso(fuso) {
    const f = Number(fuso);
    const offset = Number.isFinite(f) ? f : -3;
    const d = new Date(Date.now() + offset * 3600000);
    const ontem = new Date(d.getTime() - 86400000);
    return {
        data: formatarDataUTC(d),
        ontem: formatarDataUTC(ontem),
        diaSemana: d.getUTCDay(),
        hora: `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`
    };
}

function normalizarHora(t) {
    const s = String(t || '').trim();
    const m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (!m) return null;
    return `${pad2(m[1])}:${m[2]}:${m[3] || '00'}`;
}

// true se a loja está FECHADA agora (depois do fechamento e antes da próxima abertura), considerando a
// tabela estabelecimento_horario (um turno por dia da semana) e turnos que cruzam a meia-noite.
//   sáb 18:30-01:00 -> às 00:10 de domingo o turno de sábado ainda está aberto (NÃO é janela);
//   dom 18:30-00:00 -> às 00:10 de segunda o turno de domingo já fechou (É janela).
// Sem nenhum turno configurado na semana, não há janela (mesmo comportamento anterior de horário nulo).
function dentroDaJanelaDeRepasse(agora, horariosSemana) {
    if (!horariosSemana.some(d => dadosTurno(d))) return false;
    return !avaliarHorarioAgora(horariosSemana, agora).aberto;
}

function cpfValido(s) {
    if (!/^\d{11}$/.test(s) || /^(\d)\1{10}$/.test(s)) return false;
    const calc = (n) => {
        let soma = 0;
        for (let i = 0; i < n; i++) soma += Number(s[i]) * (n + 1 - i);
        const r = (soma * 10) % 11;
        return r === 10 ? 0 : r;
    };
    return calc(9) === Number(s[9]) && calc(10) === Number(s[10]);
}

// Descobre o tipo da chave Pix aceito pelo Payouts: EMAIL, PHONE, CPF, CNPJ.
function classificarChavePix(chave) {
    const bruta = String(chave || '').trim();
    if (!bruta) return null;
    if (bruta.includes('@')) return { type: 'EMAIL', value: bruta.toLowerCase() };

    const digitos = bruta.replace(/\D/g, '');
    if (bruta.startsWith('+') && digitos.length >= 12) return { type: 'PHONE', value: `+${digitos}` };
    if (digitos.length === 14) return { type: 'CNPJ', value: digitos, doc: digitos };
    if (digitos.length === 11) {
        if (cpfValido(digitos)) return { type: 'CPF', value: digitos, doc: digitos };
        return { type: 'PHONE', value: `+55${digitos}` };
    }
    if (digitos.length === 10) return { type: 'PHONE', value: `+55${digitos}` };
    if ((digitos.length === 12 || digitos.length === 13) && digitos.startsWith('55')) return { type: 'PHONE', value: `+${digitos}` };
    return null;
}

// Renova o access_token OAuth da loja (se houver mp_refresh_token + credenciais da aplicação).
async function renovarTokenMercadoPago(idEstabelecimento) {
    try {
        if (!process.env.MP_CLIENT_ID || !process.env.MP_CLIENT_SECRET) return null;
        const cols = await obterColunas('estabelecimento');
        if (!cols.has('mp_refresh_token')) return null;

        const rows = await executeQuery(
            'SELECT mp_refresh_token FROM estabelecimento WHERE id_estabelecimento = ?', [idEstabelecimento]);
        const refresh = rows[0] && rows[0].mp_refresh_token;
        if (!refresh) return null;

        const r = await axios.post('https://api.mercadopago.com/oauth/token', {
            client_id: process.env.MP_CLIENT_ID,
            client_secret: process.env.MP_CLIENT_SECRET,
            grant_type: 'refresh_token',
            refresh_token: refresh
        }, { headers: { 'Content-Type': 'application/json' }, timeout: 20000 });

        const novo = r.data && r.data.access_token;
        if (!novo) return null;
        await executeQuery(
            'UPDATE estabelecimento SET mp_access_token = ?, mp_refresh_token = ? WHERE id_estabelecimento = ?',
            [novo, r.data.refresh_token || refresh, idEstabelecimento]
        );
        console.log(`[RepasseMotoboy] Token MP renovado (estab ${idEstabelecimento})`);
        return novo;
    } catch (e) {
        console.error(`[RepasseMotoboy] Falha ao renovar token MP (estab ${idEstabelecimento}):`, e.response ? JSON.stringify(e.response.data) : e.message);
        return null;
    }
}

function mensagemErroMP(e) {
    if (e.response) {
        const d = e.response.data;
        const detalhe = typeof d === 'string' ? d : JSON.stringify(d);
        return `HTTP ${e.response.status}: ${detalhe}`.slice(0, 500);
    }
    return String(e.message || e).slice(0, 500);
}

// Envia o Pix (Payouts) da conta MP da loja para a chave do motoboy.
async function enviarPixMotoboyMP(tokenMP, { idRepasse, valor, chave }) {
    const k = classificarChavePix(chave);
    if (!k) throw Object.assign(new Error('Formato de chave Pix não suportado pelo Payouts (use CPF, CNPJ, e-mail ou telefone).'), { definitivo: true });

    const conta = { type: 'current', amount: valor, chave: { type: k.type, value: k.value } };
    if (k.doc) conta.owner = { identification: { type: k.type, number: k.doc } };

    const body = {
        external_reference: `repasse_motoboy_${idRepasse}`,
        point_of_interaction: { type: 'PSP_TRANSFER' },
        transaction: {
            from: { accounts: [{ amount: valor }] },
            to: { accounts: [conta] },
            total_amount: valor
        }
    };
    if (process.env.MP_PAYOUT_NOTIFICATION_URL) {
        body.seller_configuration = { notification_info: { notification_url: process.env.MP_PAYOUT_NOTIFICATION_URL } };
    }

    // Serializa UMA vez: a assinatura (se houver) precisa bater byte a byte com o corpo enviado.
    const corpo = JSON.stringify(body);

    const headers = {
        'Authorization': `Bearer ${tokenMP}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': `repasse_motoboy_${idRepasse}`, // mesmo repasse => mesma chave => MP não paga 2x
        'X-Enforce-Signature': 'false'
    };

    // Assinatura criptográfica REAL (opcional). Sem MP_PAYOUT_PRIVATE_KEY nenhum X-Signature é enviado
    // (antes ia 'true', que o MP rejeitava como "Invalid signature").
    const assinatura = assinarCorpoPayoutMP(corpo);
    if (assinatura) {
        headers['X-Signature'] = assinatura;
        headers['X-Enforce-Signature'] = 'true';
    }

    return axios.post('https://api.mercadopago.com/v1/transaction-intents/process', corpo, {
        headers,
        timeout: 30000
    });
}

// Assina o corpo do Payout com a chave privada de MP_PAYOUT_PRIVATE_KEY (RSA => RSA-SHA256, EC => ECDSA-SHA256).
// Retorna a assinatura em base64, ou null se a variável não estiver definida.
function assinarCorpoPayoutMP(corpo) {
    const pem = process.env.MP_PAYOUT_PRIVATE_KEY;
    if (!pem || !pem.trim()) return null;
    try {
        const chavePrivada = crypto.createPrivateKey(pem.replace(/\\n/g, '\n').trim());
        return crypto.sign('sha256', Buffer.from(corpo, 'utf8'), chavePrivada).toString('base64');
    } catch (e) {
        // Erro de configuração local (chave inválida): nada foi enviado ao MP, então é falha definitiva e segura para repetir.
        throw Object.assign(new Error(`MP_PAYOUT_PRIVATE_KEY inválida, não foi possível assinar o Payout: ${e.message}`), { definitivo: true });
    }
}

// Estado final do repasse
async function marcarRepassePago(idRepasse, transferId) {
    await executeQuery(
        `UPDATE motoboy_repasse SET status = 'PAGO', mp_transfer_id = ?, pago_em = NOW(), erro_mensagem = NULL WHERE id_repasse = ?`,
        [transferId ? String(transferId) : null, idRepasse]
    );
}

// liberarPedidos = true devolve os pedidos para nova tentativa; false mantém vinculados (resultado incerto).
async function marcarRepasseFalha(idRepasse, status, mensagem, liberarPedidos) {
    await executeQuery(
        'UPDATE motoboy_repasse SET status = ?, erro_mensagem = ? WHERE id_repasse = ?',
        [status, String(mensagem).slice(0, 500), idRepasse]
    );
    if (liberarPedidos) {
        await executeQuery('UPDATE pedido SET id_repasse_motoboy = NULL WHERE id_repasse_motoboy = ?', [idRepasse]);
    }
}

// Define o motoboy dos pedidos elegíveis que ficaram sem id_motorista:
// só se a loja tiver exatamente 1 motoboy online (ou, na falta, exatamente 1 cadastrado).
async function atribuirMotoboyUnicoAosPedidos(idEstabelecimento, dataCorte) {
    let unico = null;
    const online = await executeQuery(
        `SELECT id_motorista FROM motorista WHERE id_estabelecimento = ? AND status_trabalho = 'online'`,
        [idEstabelecimento]
    );
    if (online.length === 1) {
        unico = online[0].id_motorista;
    } else if (online.length === 0) {
        const todos = await executeQuery('SELECT id_motorista FROM motorista WHERE id_estabelecimento = ?', [idEstabelecimento]);
        if (todos.length === 1) unico = todos[0].id_motorista;
    }
    if (!unico) return 0;

    const r = await executeQuery(
        `UPDATE pedido SET id_motorista = ?
          WHERE id_estabelecimento = ? AND status = 'F' AND vl_entrega > 0
            AND id_repasse_motoboy IS NULL AND id_motorista IS NULL AND dt_pedido >= ?`,
        [unico, idEstabelecimento, dataCorte]
    );
    return r.affectedRows || 0;
}

// Paga UM motoboy de UMA loja. Retorna um resumo (nunca lança por falha de negócio).
async function repassarParaMotoboy(estab, idMotorista, dataCorte) {
    const { conn, liberar } = await obterConexaoTransacao();
    let idRepasse = null;
    let qtdPedidos = 0;
    let chave = null;
    let mpTokenMotoboy = '';  // conta Mercado Pago do motoboy (OAuth) - obrigatória no modo cobrança
    let valorBruto = 0;      // soma integral de vl_entrega dos pedidos elegíveis
    let valorDesconto = 0;   // desconto percentual sobre o valorBruto
    let valorLiquido = 0;    // valorBruto - valorDesconto (valor enviado no Pix)

    // Config inválida: não paga nada (evita Pix com valor errado) e não marca pedido algum
    if (!REPASSE_MOTOBOY_DESCONTO_VALIDO) {
        liberar();
        return { id_motorista: idMotorista, status: 'ERRO_INTERNO', erro: 'REPASSE_MOTOBOY_DESCONTO_PERCENTUAL inválido (use um número entre 0 e 100).' };
    }

    try {
        await queryConn(conn, 'START TRANSACTION');

        const mot = await queryConn(
            conn,
            'SELECT id_motorista, chave_pix, mp_access_token FROM motorista WHERE id_motorista = ? AND id_estabelecimento = ? LIMIT 1',
            [idMotorista, estab.id_estabelecimento]
        );
        if (!mot.length) {
            await queryConn(conn, 'ROLLBACK');
            return { id_motorista: idMotorista, status: 'IGNORADO', motivo: 'motorista_nao_pertence_a_loja' };
        }
        chave = String(mot[0].chave_pix || '').trim();
        mpTokenMotoboy = String(mot[0].mp_access_token || '').trim();

        // Trava as linhas elegíveis: outra execução simultânea espera e depois não enxerga mais esses pedidos
        const pedidos = await queryConn(
            conn,
            `SELECT id_pedido, vl_entrega, DATE_FORMAT(dt_pedido, '%Y-%m-%d') AS dia FROM pedido
              WHERE id_estabelecimento = ? AND id_motorista = ? AND status = 'F'
                AND vl_entrega > 0 AND id_repasse_motoboy IS NULL AND dt_pedido >= ?
              FOR UPDATE`,
            [estab.id_estabelecimento, idMotorista, dataCorte]
        );
        if (!pedidos.length) {
            await queryConn(conn, 'ROLLBACK');
            return { id_motorista: idMotorista, status: 'NADA_A_PAGAR' };
        }

        const totalCents = pedidos.reduce((s, p) => s + emCentavos(p.vl_entrega), 0);
        qtdPedidos = pedidos.length;
        valorBruto = deCentavos(totalCents);
        valorDesconto = Number((valorBruto * (REPASSE_MOTOBOY_DESCONTO_PERCENTUAL / 100)).toFixed(2));
        valorLiquido = Number((valorBruto - valorDesconto).toFixed(2));
        if (valorBruto <= 0 || valorLiquido <= 0) {
            await queryConn(conn, 'ROLLBACK');
            return { id_motorista: idMotorista, status: 'NADA_A_PAGAR' };
        }

        // Só preenche colunas que existem na tabela (qtd_pedidos / chave_pix são opcionais)
        const cols = await obterColunas('motoboy_repasse');
        const dados = {
            id_estabelecimento: estab.id_estabelecimento,
            id_motorista: idMotorista,
            valor_bruto: valorBruto,
            valor_desconto: valorDesconto,
            valor_liquido: valorLiquido,
            status: 'PROCESSANDO'
        };
        if (cols.has('qtd_pedidos')) dados.qtd_pedidos = qtdPedidos;
        if (cols.has('qtd_entregas')) dados.qtd_entregas = qtdPedidos;
        // data_turno = dia do pedido mais antigo do lote (o turno que cruza a meia-noite fica com o dia em que abriu)
        if (cols.has('data_turno')) dados.data_turno = pedidos.map(p => p.dia).filter(Boolean).sort()[0] || null;
        if (cols.has('chave_pix')) dados.chave_pix = chave || null;
        const campos = Object.keys(dados).filter(c => cols.has(c));

        const ins = await queryConn(
            conn,
            `INSERT INTO motoboy_repasse (${campos.map(c => `\`${c}\``).join(', ')}) VALUES (${campos.map(() => '?').join(', ')})`,
            campos.map(c => dados[c])
        );
        idRepasse = ins.insertId;

        await queryConn(
            conn,
            'UPDATE pedido SET id_repasse_motoboy = ? WHERE id_pedido IN (?)',
            [idRepasse, pedidos.map(p => p.id_pedido)]
        );

        await queryConn(conn, 'COMMIT');
    } catch (e) {
        try { await queryConn(conn, 'ROLLBACK'); } catch (_) { /* conexão já fechada */ }
        console.error(`[RepasseMotoboy] Erro ao preparar repasse (estab ${estab.id_estabelecimento}, motorista ${idMotorista}):`, e.message);
        return { id_motorista: idMotorista, status: 'ERRO_INTERNO', erro: e.message };
    } finally {
        liberar();
    }

    // MODO COBRANÇA: o motoboy precisa ter conectado a conta Mercado Pago (o Pix cai direto nela, com split).
    // Sem conta conectada: não cobra ninguém e devolve os pedidos para quando ele conectar.
    if (modoRepasse() === 'cobranca' && !mpTokenMotoboy) {
        const msgSemConta = 'Motoboy sem conta Mercado Pago conectada. Peça para ele conectar em Integrações.';
        try {
            await garantirEstruturaCobrancaRepasse(); // garante que a coluna status aceita SEM_CONTA_MP
            await marcarRepasseFalha(idRepasse, 'SEM_CONTA_MP', msgSemConta, true);
        } catch (e) {
            console.error(`[RepasseMotoboy] Falha ao gravar SEM_CONTA_MP do repasse ${idRepasse}:`, e.message);
        }
        console.warn(`[RepasseMotoboy] Motorista ${idMotorista} sem conta Mercado Pago conectada (R$ ${valorBruto.toFixed(2)} pendentes)`);
        return { id_motorista: idMotorista, id_repasse: idRepasse, valor_bruto: valorBruto, valor_desconto: valorDesconto, valor_liquido: valorLiquido, status: 'SEM_CONTA_MP', erro: msgSemConta, pedidos_liberados: true };
    }

    // Sem chave Pix: não chama a API, devolve os pedidos para quando a chave for cadastrada
    if (modoRepasse() !== 'cobranca' && !chave) {
        await marcarRepasseFalha(idRepasse, 'SEM_CHAVE_PIX', 'Motoboy sem chave Pix cadastrada.', true);
        console.warn(`[RepasseMotoboy] Motorista ${idMotorista} sem chave Pix (R$ ${valorLiquido.toFixed(2)} pendentes)`);
        return { id_motorista: idMotorista, id_repasse: idRepasse, valor_bruto: valorBruto, valor_desconto: valorDesconto, valor_liquido: valorLiquido, status: 'SEM_CHAVE_PIX' };
    }

    // MODO COBRANÇA (padrão): em vez de baixa manual, gera uma cobrança Pix OFICIAL do Mercado Pago (valor_bruto = líquido do
    // motoboy + comissão). O repasse fica PENDENTE_PAGAMENTO até o webhook confirmar o pagamento (ver bloco "PAGAMENTO DO
    // REPASSE 100% AUTOMÁTICO"). Os pedidos continuam vinculados ao repasse (id_repasse_motoboy): não são cobrados de novo.
    if (modoRepasse() === 'cobranca') {
        try {
            await executeQuery(
                `UPDATE motoboy_repasse SET status = 'PENDENTE_PAGAMENTO', erro_mensagem = NULL WHERE id_repasse = ?`,
                [idRepasse]
            );
        } catch (e) {
            // nada foi cobrado: devolve os pedidos para nova tentativa
            const msg = `Não foi possível deixar o repasse aguardando pagamento: ${e.message}`;
            try { await marcarRepasseFalha(idRepasse, 'ERRO', msg, true); } catch (e2) {
                console.error(`[RepasseMotoboy] Falha ao gravar erro do repasse ${idRepasse}:`, e2.message);
            }
            console.error(`[RepasseMotoboy] ERRO no repasse ${idRepasse}: ${msg}`);
            return { id_motorista: idMotorista, id_repasse: idRepasse, valor_bruto: valorBruto, valor_desconto: valorDesconto, valor_liquido: valorLiquido, status: 'ERRO', erro: msg, pedidos_liberados: true };
        }

        // Se o Mercado Pago falhar aqui o repasse segue PENDENTE_PAGAMENTO: a cobrança é recriada quando a tela abrir
        let qr = null;
        let erroCobranca = null;
        try {
            const c = await garantirCobrancaPixRepasse(idRepasse);
            qr = c.ok ? c.qr : null;
        } catch (e) {
            erroCobranca = e.message;
        }
        console.log(`[RepasseMotoboy] PENDENTE_PAGAMENTO: repasse ${idRepasse} motorista ${idMotorista} | Pix total R$ ${valorBruto.toFixed(2)} = líquido R$ ${valorLiquido.toFixed(2)} + comissão R$ ${valorDesconto.toFixed(2)} (${qtdPedidos} pedido(s))${erroCobranca ? ' | cobrança falhou: ' + erroCobranca : ''}`);
        return { id_motorista: idMotorista, id_repasse: idRepasse, valor_bruto: valorBruto, valor_desconto: valorDesconto, valor_liquido: valorLiquido, pedidos: qtdPedidos, status: 'PENDENTE_PAGAMENTO', pix_copia_e_cola: qr, ...(erroCobranca ? { erro_cobranca: erroCobranca } : {}) };
    }

    let tokenMP = estab.mp_access_token;
    try {
        let resp;
        try {
            resp = await enviarPixMotoboyMP(tokenMP, { idRepasse, valor: valorLiquido, chave });
        } catch (e) {
            if (e.response && e.response.status === 401) {
                const novo = await renovarTokenMercadoPago(estab.id_estabelecimento);
                if (!novo) throw e;
                tokenMP = novo;
                resp = await enviarPixMotoboyMP(tokenMP, { idRepasse, valor: valorLiquido, chave });
            } else {
                throw e;
            }
        }

        const dados = resp.data || {};
        const statusMP = String(
            (dados.transaction && dados.transaction.status) || dados.status || ''
        ).toLowerCase();
        if (['failed', 'rejected', 'cancelled', 'canceled', 'refused', 'denied'].includes(statusMP)) {
            const msg = `Transferência recusada pelo Mercado Pago (status ${statusMP}): ${JSON.stringify(dados).slice(0, 400)}`;
            await marcarRepasseFalha(idRepasse, 'ERRO', msg, true);
            return { id_motorista: idMotorista, id_repasse: idRepasse, valor_bruto: valorBruto, valor_desconto: valorDesconto, valor_liquido: valorLiquido, status: 'ERRO', erro: msg };
        }

        await marcarRepassePago(idRepasse, dados.id || (dados.transaction && dados.transaction.id));
        console.log(`[RepasseMotoboy] PAGO: estab ${estab.id_estabelecimento} -> motorista ${idMotorista} bruto R$ ${valorBruto.toFixed(2)} - desconto R$ ${valorDesconto.toFixed(2)} (${REPASSE_MOTOBOY_DESCONTO_PERCENTUAL}%) = líquido R$ ${valorLiquido.toFixed(2)} (${qtdPedidos} pedido(s), repasse ${idRepasse})`);
        return { id_motorista: idMotorista, id_repasse: idRepasse, valor_bruto: valorBruto, valor_desconto: valorDesconto, valor_liquido: valorLiquido, pedidos: qtdPedidos, status: 'PAGO', mp_transfer_id: dados.id || null };
    } catch (e) {
        const msg = e.definitivo ? e.message : mensagemErroMP(e);
        if (/invalid signature/i.test(msg)) {
            repasseAssinaturaInvalida = true;
            console.error('[RepasseMotoboy] Mercado Pago recusou a assinatura do Payout. Modo COBRANÇA ativado até reiniciar o servidor. ' +
                          'Configure MP_PAYOUT_PRIVATE_KEY ou defina REPASSE_MOTOBOY_MODO=cobranca.');
        }
        // Sem resposta (timeout/queda de rede) ou 5xx: o Pix PODE ter saído. Não solta os pedidos
        // (evita pagar em dobro numa nova tentativa); fica ERRO para conferência manual.
        const incerto = !e.definitivo && (!e.response || e.response.status >= 500);
        try {
            await marcarRepasseFalha(
                idRepasse, 'ERRO',
                incerto ? `CONFERIR NO MERCADO PAGO ANTES DE REPETIR (resultado incerto) - ${msg}` : msg,
                !incerto
            );
        } catch (e2) {
            console.error(`[RepasseMotoboy] Falha ao gravar erro do repasse ${idRepasse}:`, e2.message);
        }
        console.error(`[RepasseMotoboy] ERRO no repasse ${idRepasse}: ${msg}`);
        return { id_motorista: idMotorista, id_repasse: idRepasse, valor_bruto: valorBruto, valor_desconto: valorDesconto, valor_liquido: valorLiquido, status: 'ERRO', erro: msg, pedidos_liberados: !incerto };
    }
}

// Processa as lojas elegíveis.
//   idEstabelecimento : limita a uma loja (rota manual)
//   forcar            : ignora janela de horário e espera de nova tentativa (rota manual)
//   dataInicio        : 'YYYY-MM-DD' de corte (senão: env, senão 00:00 de ontem no fuso da loja)
async function processarRepassesMotoboy({ idEstabelecimento = null, forcar = false, dataInicio = null } = {}) {
    const params = [];
    let filtro = '';
    if (idEstabelecimento) { filtro = 'AND id_estabelecimento = ?'; params.push(idEstabelecimento); }

    // Não filtra por mp_access_token nem por "status" no SQL: lojas descartadas em silêncio eram a causa de
    // "nada acontece e nada é gravado". Toda decisão de pular uma loja é tomada em JS e vai para o log.
    // O filtro de loja desativada só entra se a coluna existir, e só exclui valores explícitos de "inativo".
    const colsEstab = await obterColunas('estabelecimento');
    const filtroAtiva = colsEstab.has('status')
        ? "AND (status IS NULL OR CAST(status AS CHAR) NOT IN ('0','N','I'))"
        : '';
    const colMpToken = colsEstab.has('mp_access_token') ? 'mp_access_token' : 'NULL AS mp_access_token';
    const colFuso = colsEstab.has('fuso_horario_cidade') ? 'fuso_horario_cidade' : 'NULL AS fuso_horario_cidade';

    const lojas = await executeQuery(
        `SELECT id_estabelecimento, horario_abertura, horario_fechamento, ${colFuso}, ${colMpToken}
           FROM estabelecimento
          WHERE 1 = 1 ${filtroAtiva} ${filtro}`,
        params
    );

    const tokenPlataforma = process.env.MP_ACCESS_TOKEN || '';
    // Lojas (ids separados por vírgula) autorizadas a pagar motoboy com a conta Mercado Pago da PLATAFORMA.
    // Padrão: vazio (nenhuma). Exemplo no Render: REPASSE_MOTOBOY_LOJAS_TOKEN_PLATAFORMA=1
    const lojasTokenPlataforma = new Set(
        String(process.env.REPASSE_MOTOBOY_LOJAS_TOKEN_PLATAFORMA || '')
            .split(',').map(x => x.trim()).filter(Boolean)
    );

    const resultado = [];
    for (const loja of lojas) {
        const rLoja = { id_estabelecimento: loja.id_estabelecimento, repasses: [] };
        const tag = `[RepasseMotoboy] estab ${loja.id_estabelecimento}`;
        try {
            // 1) Qual token paga o Pix?
            const tokenLoja = String(loja.mp_access_token || '').trim();
            const permitePlataforma = lojasTokenPlataforma.has(String(loja.id_estabelecimento));
            let tokenParaPagar = tokenLoja;
            if (modoRepasse() === 'cobranca') {
                // Modo cobrança: cobra e paga pela conta da PLATAFORMA (MP_ACCESS_TOKEN); a loja não precisa de token próprio
                if (!tokenPlataforma) {
                    rLoja.pulado = 'plataforma_sem_mp_access_token';
                    console.warn(`${tag}: PULADA - MP_ACCESS_TOKEN da plataforma não configurado (necessário para cobrar o repasse).`);
                    resultado.push(rLoja);
                    continue;
                }
            } else if (!tokenLoja) {
                if (permitePlataforma && tokenPlataforma) tokenParaPagar = tokenPlataforma;
                else {
                    rLoja.pulado = 'loja_sem_mp_access_token';
                    console.warn(`${tag}: PULADA - sem mp_access_token próprio. Para pagar com a conta da plataforma, inclua o id em REPASSE_MOTOBOY_LOJAS_TOKEN_PLATAFORMA.`);
                    resultado.push(rLoja);
                    continue;
                }
            } else if (tokenPlataforma && tokenLoja === tokenPlataforma && !permitePlataforma) {
                // Token igual ao da plataforma = loja sem conta própria vinculada: nunca paga com o dinheiro da plataforma
                // a menos que o id da loja esteja liberado na variável acima.
                rLoja.pulado = 'loja_sem_conta_mercado_pago_propria';
                console.warn(`${tag}: PULADA - mp_access_token é igual ao MP_ACCESS_TOKEN da plataforma. Para liberar, inclua o id em REPASSE_MOTOBOY_LOJAS_TOKEN_PLATAFORMA.`);
                resultado.push(rLoja);
                continue;
            }
            const lojaPagadora = { ...loja, mp_access_token: tokenParaPagar };

            // 2) Está na janela pós-fechamento?
            const agora = agoraNoFuso(loja.fuso_horario_cidade);
            const horariosSemana = await carregarHorariosSemana(loja.id_estabelecimento, loja.horario_abertura, loja.horario_fechamento);
            const naJanela = dentroDaJanelaDeRepasse(agora, horariosSemana);
            if (!forcar && !naJanela) {
                rLoja.pulado = 'fora_da_janela_pos_fechamento';
                const hojeH = horariosSemana[agora.diaSemana];
                const hojeTxt = hojeH.fechado ? 'fechado' : `${hojeH.horario_abertura}-${hojeH.horario_fechamento}`;
                console.log(`${tag}: fora da janela (agora ${agora.hora} no fuso da loja, dia ${agora.diaSemana}; hoje ${hojeTxt}).`);
                resultado.push(rLoja);
                continue;
            }

            // 3) Data de corte
            const corteEnv = /^\d{4}-\d{2}-\d{2}$/.test(String(process.env.REPASSE_MOTOBOY_DATA_INICIO || ''))
                ? process.env.REPASSE_MOTOBOY_DATA_INICIO : null;
            const corteManual = /^\d{4}-\d{2}-\d{2}$/.test(String(dataInicio || '')) ? dataInicio : null;
            const dataCorte = `${corteManual || corteEnv || agora.ontem} 00:00:00`;

            await atribuirMotoboyUnicoAosPedidos(loja.id_estabelecimento, dataCorte);

            const grupos = await executeQuery(
                `SELECT id_motorista FROM pedido
                  WHERE id_estabelecimento = ? AND status = 'F' AND vl_entrega > 0
                    AND id_repasse_motoboy IS NULL AND id_motorista IS NOT NULL AND dt_pedido >= ?
                  GROUP BY id_motorista`,
                [loja.id_estabelecimento, dataCorte]
            );
            console.log(`${tag}: na janela (agora ${agora.hora}); corte ${dataCorte}; ${grupos.length} motoboy(s) com pedidos elegíveis.`);

            for (const g of grupos) {
                const chaveFalha = `${loja.id_estabelecimento}:${g.id_motorista}`;
                const ultima = repasseMotoboyUltimaFalha.get(chaveFalha);
                if (!forcar && ultima && Date.now() - ultima < REPASSE_MOTOBOY_RETRY_MS) {
                    rLoja.repasses.push({ id_motorista: g.id_motorista, status: 'AGUARDANDO_NOVA_TENTATIVA' });
                    console.log(`${tag}: motorista ${g.id_motorista} em espera de nova tentativa (falha anterior há ${Math.round((Date.now() - ultima) / 60000)} min; reinicie o servidor ou use a rota manual para forçar).`);
                    continue;
                }

                const r = await repassarParaMotoboy(lojaPagadora, g.id_motorista, dataCorte);
                if (['ERRO', 'SEM_CHAVE_PIX', 'SEM_CONTA_MP'].includes(r.status)) repasseMotoboyUltimaFalha.set(chaveFalha, Date.now());
                else repasseMotoboyUltimaFalha.delete(chaveFalha);
                rLoja.repasses.push(r);
                console.log(`${tag}: motorista ${g.id_motorista} -> ${r.status}${r.erro ? ' (' + r.erro + ')' : ''}`);
            }
        } catch (e) {
            console.error(`${tag}: ERRO -`, e.message);
            rLoja.erro = e.message;
        }
        resultado.push(rLoja);
    }
    return resultado;
}

// Rotina agendada (5 em 5 min) com trava anti-sobreposição
async function rodarRotinaRepasseMotoboy() {
    if (repasseMotoboyEmExecucao) return;
    repasseMotoboyEmExecucao = true;
    try {
        const r = await processarRepassesMotoboy({ forcar: false });
        console.log(`[RepasseMotoboy] Rotina concluída: ${r.length} loja(s) avaliada(s).`);
    } catch (e) {
        console.error('[RepasseMotoboy] Erro na rotina agendada:', e.message);
    } finally {
        repasseMotoboyEmExecucao = false;
    }
}

if (String(process.env.REPASSE_MOTOBOY_AUTO || 'true').toLowerCase() !== 'false') {
    setInterval(rodarRotinaRepasseMotoboy, REPASSE_MOTOBOY_INTERVALO_MS);
    // Roda também logo após subir o servidor: no Render cada deploy/reinício zera o setInterval, e se o
    // servidor reinicia com frequência menor que 5 min a rotina nunca chegava a disparar.
    // O atraso curto dá tempo da conexão com o banco ficar pronta. A trava contra pagamento duplicado
    // continua valendo (flag repasseMotoboyEmExecucao + SELECT ... FOR UPDATE + id_repasse_motoboy).
    setTimeout(rodarRotinaRepasseMotoboy, 15 * 1000);
    console.log('[RepasseMotoboy] Rotina agendada a cada 5 minutos (e uma execução 15s após iniciar).');
}

// Dispara/testa o fechamento manualmente (só da loja do usuário logado; ignora janela de horário e espera)
// Body opcional: { "data_inicio": "YYYY-MM-DD" }
app.post('/motoboys/processar-repasses', token.ValidateJWT, async (req, res) => {
    if (repasseMotoboyEmExecucao) {
        return res.status(409).json({ error: 'Já existe um processamento de repasses em andamento. Tente novamente em instantes.' });
    }
    repasseMotoboyEmExecucao = true;
    try {
        const resultado = await processarRepassesMotoboy({
            idEstabelecimento: req.id_estabelecimento,
            forcar: true,
            dataInicio: (req.body && req.body.data_inicio) || null
        });
        return res.status(200).json({ message: 'Processamento concluído.', resultado });
    } catch (e) {
        console.error('[RepasseMotoboy] Erro na rota manual:', e);
        return res.status(500).json({ error: e.message });
    } finally {
        repasseMotoboyEmExecucao = false;
    }
});

// ===================================================================================
// PAGAMENTO DO REPASSE 100% AUTOMÁTICO (cobrança Pix do Mercado Pago + webhook)
//
// >>> SPLIT DIRETO (atual): a cobrança Pix é criada com o mp_access_token (OAuth) do PRÓPRIO MOTOBOY, com
//     application_fee = 1% do valor_bruto (cai na conta MP_ACCESS_TOKEN da plataforma). O Mercado Pago ainda desconta
//     a tarifa dele (~0,99%) do recebedor, fechando os ~2% de desconto do repasse. O dinheiro cai direto na conta MP
//     do motoboy, então o webhook (approved) marca o repasse como PAGO sem Payouts (mp_split = 1).
//     Motoboy sem conta conectada => status SEM_CONTA_MP. Repasses antigos (mp_split = 0) seguem o fluxo legado abaixo.
//     Variável opcional: REPASSE_MOTOBOY_APPLICATION_FEE_PERCENT=1
//
// Fluxo (REPASSE_MOTOBOY_MODO=cobranca, padrão). NÃO existe mais baixa manual.
//   1) O fechamento cria o repasse (motoboy_repasse) e uma cobrança Pix OFICIAL no Mercado Pago, na conta da
//      plataforma (MP_ACCESS_TOKEN), no valor_bruto = líquido do motoboy + comissão (valor_desconto, 2%).
//      external_reference = repasse_motoboy_<id_repasse>. O QR Code / Copia e Cola da tela é o dessa cobrança.
//   2) O lojista paga. O webhook do MP (POST /pix/webhook) avisa; o servidor NUNCA confia no corpo: consulta o
//      pagamento na API do MP e só aceita se status = approved e external_reference + valor baterem com o repasse.
//   3) Aprovado: grava mp_payment_id (comprovante oficial) e status PAGAMENTO_CONFIRMADO; em seguida envia o líquido
//      ao motoboy (Payouts, conta da plataforma) e fecha o repasse como PAGO com mp_transfer_id. A comissão já ficou
//      na conta da plataforma (veio junto com a cobrança), por isso NÃO vai mais para o ledger (repasse_lancamento).
//   4) A tela consulta GET /motoboys/repasses/:id/status a cada 3 s. Se o webhook se perder, essa consulta (no máx.
//      1x a cada 12 s por repasse) e uma rotina de 2 em 2 min conferem o pagamento direto no MP.
//   Status: PENDENTE_PAGAMENTO -> PAGAMENTO_CONFIRMADO -> PAGO  (PAGAMENTO_CONFIRMADO = dinheiro recebido, envio ao
//   motoboy em andamento/repetindo; os pedidos NUNCA são liberados nesse estado, para não cobrar duas vezes).
//
// Variáveis: MP_ACCESS_TOKEN (obrigatória), API_PUBLIC_URL (notification_url do webhook),
//   REPASSE_MOTOBOY_PIX_EXPIRA_MIN=1440 (validade da cobrança, mín. 30), REPASSE_MOTOBOY_PAYER_EMAIL (e-mail do pagador),
//   REPASSE_MOTOBOY_CONFERENCIA=false (desliga a rotina de conferência de 2 em 2 min).
// ===================================================================================
const REPASSE_MOTOBOY_PIX_EXPIRA_MIN = (() => {
    const n = Number(process.env.REPASSE_MOTOBOY_PIX_EXPIRA_MIN);
    return Number.isFinite(n) && n >= 30 ? Math.floor(n) : 1440;
})();

function tokenPlataformaRepasse() {
    const t = String(process.env.MP_ACCESS_TOKEN || '').trim();
    if (!t) throw Object.assign(new Error('MP_ACCESS_TOKEN da plataforma não está configurado no servidor.'), { definitivo: true });
    return t;
}

// Colunas novas de motoboy_repasse (criadas sozinhas, uma única vez) + status aceitando PAGAMENTO_CONFIRMADO.
let estruturaCobrancaRepasseOk = false;
async function garantirEstruturaCobrancaRepasse() {
    if (estruturaCobrancaRepasseOk) return;
    const cols = await executeQuery('SHOW COLUMNS FROM `motoboy_repasse`');
    const mapa = new Map(cols.map(c => [c.Field, c]));
    const novas = [
        ['mp_cobranca_id', 'VARCHAR(40) NULL DEFAULT NULL'],   // id da cobrança Pix criada (usado para achar o repasse no webhook)
        ['mp_cobranca_seq', 'INT NOT NULL DEFAULT 0'],          // nº da geração da cobrança (idempotência + trava de criação)
        ['mp_qr_code', 'TEXT NULL'],                            // Pix Copia e Cola da cobrança
        ['mp_expira_ms', 'BIGINT NULL DEFAULT NULL'],           // validade da cobrança (epoch ms)
        ['mp_payment_id', 'VARCHAR(40) NULL DEFAULT NULL'],     // COMPROVANTE: só é gravado quando o MP confirma "approved"
        ['pix_confirmado_em', 'DATETIME NULL DEFAULT NULL'],
        ['payout_iniciado_em', 'DATETIME NULL DEFAULT NULL'],   // trava do envio ao motoboy
        ['mp_split', 'TINYINT(1) NOT NULL DEFAULT 0']           // 1 = cobrança criada direto na conta MP do motoboy (application_fee); 0 = legado (conta da plataforma + Payouts)
    ];
    for (const [nome, def] of novas) {
        if (!mapa.has(nome)) {
            await executeQuery(`ALTER TABLE \`motoboy_repasse\` ADD COLUMN \`${nome}\` ${def}`);
            console.log(`[RepasseMotoboy] Coluna motoboy_repasse.${nome} criada.`);
        }
    }

    // status ENUM (ou VARCHAR curto) precisa aceitar PAGAMENTO_CONFIRMADO
    const st = mapa.get('status');
    if (st) {
        const tipo = String(st.Type || '');
        const varchar = tipo.match(/^varchar\((\d+)\)/i);
        const precisa = (/^enum\(/i.test(tipo) && (!/PAGAMENTO_CONFIRMADO/i.test(tipo) || !/SEM_CONTA_MP/i.test(tipo))) || (varchar && Number(varchar[1]) < 24);
        if (precisa) {
            const nulo = String(st.Null).toUpperCase() === 'YES' ? 'NULL' : 'NOT NULL';
            const padrao = st.Default != null ? ` DEFAULT '${String(st.Default).replace(/'/g, "''")}'` : '';
            await executeQuery(`ALTER TABLE \`motoboy_repasse\` MODIFY COLUMN \`status\` VARCHAR(30) ${nulo}${padrao}`);
            console.log('[RepasseMotoboy] motoboy_repasse.status agora é VARCHAR(30).');
        }
    }

    try {
        const idx = await executeQuery('SHOW INDEX FROM `motoboy_repasse`');
        const tem = (n) => idx.some(i => i.Key_name === n);
        if (!tem('idx_repasse_mp_cobranca')) await executeQuery('ALTER TABLE `motoboy_repasse` ADD INDEX `idx_repasse_mp_cobranca` (`mp_cobranca_id`)');
        // um mesmo pagamento do MP nunca pode quitar dois repasses
        if (!tem('uq_repasse_mp_payment')) await executeQuery('ALTER TABLE `motoboy_repasse` ADD UNIQUE KEY `uq_repasse_mp_payment` (`mp_payment_id`)');
    } catch (e) {
        console.warn('[RepasseMotoboy] Não foi possível criar os índices de mp_cobranca_id/mp_payment_id:', e.message);
    }

    cacheColunas.delete('motoboy_repasse');
    estruturaCobrancaRepasseOk = true;
}

// ---- Conta Mercado Pago do MOTOBOY (OAuth) ----
async function obterTokenMPMotoboy(idMotorista) {
    if (!idMotorista) return '';
    const rows = await executeQuery('SELECT mp_access_token FROM motorista WHERE id_motorista = ? LIMIT 1', [idMotorista]);
    return String((rows[0] && rows[0].mp_access_token) || '').trim();
}

// Renova o access_token OAuth do motoboy (mp_refresh_token + MP_CLIENT_ID/MP_CLIENT_SECRET).
async function renovarTokenMPMotoboy(idMotorista) {
    try {
        if (!process.env.MP_CLIENT_ID || !process.env.MP_CLIENT_SECRET) return null;
        const rows = await executeQuery('SELECT mp_refresh_token FROM motorista WHERE id_motorista = ? LIMIT 1', [idMotorista]);
        const refresh = rows[0] && rows[0].mp_refresh_token;
        if (!refresh) return null;
        const r = await axios.post('https://api.mercadopago.com/oauth/token', {
            client_id: process.env.MP_CLIENT_ID,
            client_secret: process.env.MP_CLIENT_SECRET,
            grant_type: 'refresh_token',
            refresh_token: refresh
        }, { headers: { 'Content-Type': 'application/json' }, timeout: 20000 });
        const novo = r.data && r.data.access_token;
        if (!novo) return null;
        await executeQuery(
            'UPDATE motorista SET mp_access_token = ?, mp_refresh_token = ? WHERE id_motorista = ?',
            [novo, r.data.refresh_token || refresh, idMotorista]
        );
        console.log(`[RepasseMotoboy] Token MP do motoboy ${idMotorista} renovado.`);
        return novo;
    } catch (e) {
        console.error(`[RepasseMotoboy] Falha ao renovar token MP do motoboy ${idMotorista}:`, e.response ? JSON.stringify(e.response.data) : e.message);
        return null;
    }
}

// Consulta o pagamento no MP. Tenta o token do motoboy (cobranças novas) e, se não achar, o da plataforma (cobranças antigas).
async function consultarPagamentoRepasseMP(mpPaymentId, idMotorista) {
    const url = `https://api.mercadopago.com/v1/payments/${encodeURIComponent(mpPaymentId)}`;
    const tentativas = [];
    const tm = await obterTokenMPMotoboy(idMotorista);
    if (tm) tentativas.push({ tipo: 'motoboy', t: tm });
    const tp = String(process.env.MP_ACCESS_TOKEN || '').trim();
    if (tp) tentativas.push({ tipo: 'plataforma', t: tp });
    if (!tentativas.length) tokenPlataformaRepasse(); // lança o erro de configuração

    let ultimoErro = null;
    for (const tent of tentativas) {
        try {
            const r = await axios.get(url, { headers: { Authorization: `Bearer ${tent.t}` }, timeout: 20000 });
            return r.data || {};
        } catch (e) {
            if (e.response && e.response.status === 401 && tent.tipo === 'motoboy') {
                const novo = await renovarTokenMPMotoboy(idMotorista);
                if (novo) {
                    try {
                        const r2 = await axios.get(url, { headers: { Authorization: `Bearer ${novo}` }, timeout: 20000 });
                        return r2.data || {};
                    } catch (e2) { ultimoErro = e2; continue; }
                }
            }
            if (e.response && [401, 403, 404].includes(e.response.status)) { ultimoErro = e; continue; }
            throw e;
        }
    }
    throw ultimoErro || new Error('Não foi possível consultar o pagamento no Mercado Pago.');
}

// Cancela a cobrança antiga (vencida). Tenta a conta do motoboy e a da plataforma; falhar aqui não é problema.
async function cancelarPagamentoRepasseMP(mpPaymentId, idMotorista) {
    const tokens = [];
    try { const tm = await obterTokenMPMotoboy(idMotorista); if (tm) tokens.push(tm); } catch (_) { /* segue */ }
    const tp = String(process.env.MP_ACCESS_TOKEN || '').trim();
    if (tp) tokens.push(tp);
    for (const tk of tokens) {
        try {
            await axios.put(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(mpPaymentId)}`,
                { status: 'cancelled' },
                { headers: { Authorization: `Bearer ${tk}` }, timeout: 15000 });
            return;
        } catch (_) { /* tenta o próximo / já vencida */ }
    }
}

// Cria a cobrança Pix do repasse (valor_bruto = líquido do motoboy + comissão). seq = geração (chave de idempotência).
async function criarCobrancaPixRepasse(rep, seq) {
    const valor = deCentavos(emCentavos(rep.valor_bruto));
    if (!(valor > 0)) throw Object.assign(new Error('Valor do repasse inválido para gerar a cobrança.'), { definitivo: true });

    const emailPagador = emailValido(process.env.REPASSE_MOTOBOY_PAYER_EMAIL) ? String(process.env.REPASSE_MOTOBOY_PAYER_EMAIL).trim() : 'repasse@99burger.com';
    const body = {
        transaction_amount: valor,
        description: `Repasse motoboy #${rep.id_repasse}`,
        payment_method_id: 'pix',
        external_reference: `repasse_motoboy_${rep.id_repasse}`,
        payer: { email: emailPagador, first_name: 'Repasse', last_name: 'Motoboy' },
        date_of_expiration: dataExpiracaoPix(REPASSE_MOTOBOY_PIX_EXPIRA_MIN)
    };
    if (urlPublicaDaApi()) {
        body.notification_url = `${urlPublicaDaApi()}/pix/webhook`;
    } else {
        console.warn('[RepasseMotoboy] API_PUBLIC_URL não definida: a cobrança sai sem webhook (a confirmação depende da conferência periódica).');
    }
    const expiraMs = Date.now() + REPASSE_MOTOBOY_PIX_EXPIRA_MIN * 60 * 1000;

    // SPLIT DIRETO: a cobrança é criada na conta Mercado Pago do MOTOBOY; o application_fee (1% do valor_bruto)
    // cai na conta da plataforma (dona do app OAuth) e o MP desconta a tarifa dele (~0,99%) do recebedor.
    let tokenMotoboy = await obterTokenMPMotoboy(rep.id_motorista);
    if (!tokenMotoboy) {
        throw Object.assign(new Error('Motoboy sem conta Mercado Pago conectada (SEM_CONTA_MP).'), { definitivo: true });
    }
    const pctFee = Number(process.env.REPASSE_MOTOBOY_APPLICATION_FEE_PERCENT);
    const percentualFee = Number.isFinite(pctFee) && pctFee >= 0 && pctFee < 100 ? pctFee : 1;
    const applicationFee = Number((valor * (percentualFee / 100)).toFixed(2));
    if (applicationFee > 0 && applicationFee < valor) body.application_fee = applicationFee;

    const postar = (tk) => axios.post('https://api.mercadopago.com/v1/payments', body, {
        timeout: 20000,
        headers: {
            'Authorization': `Bearer ${tk}`,
            'Content-Type': 'application/json',
            'X-Idempotency-Key': `repasse_cobranca_${rep.id_repasse}_${seq}`
        }
    });
    let r;
    try {
        r = await postar(tokenMotoboy);
    } catch (e) {
        if (e.response && e.response.status === 401) {
            const novo = await renovarTokenMPMotoboy(rep.id_motorista);
            if (!novo) throw e;
            r = await postar(novo);
        } else {
            throw e;
        }
    }
    const td = r.data && r.data.point_of_interaction && r.data.point_of_interaction.transaction_data;
    if (!r.data || !r.data.id || !td || !td.qr_code) throw new Error('O Mercado Pago não devolveu o QR Code do Pix.');
    return { id: String(r.data.id), qr: td.qr_code, expiraMs };
}

// Garante UMA cobrança vigente para o repasse PENDENTE_PAGAMENTO (cria, ou recria se venceu).
// Retorna { ok, qr, expira_ms } | { ok: false, motivo }. Lança erro se o Mercado Pago falhar.
async function garantirCobrancaPixRepasse(idRepasse) {
    await garantirEstruturaCobrancaRepasse();
    const rows = await executeQuery(
        `SELECT id_repasse, id_motorista, status, valor_bruto, mp_cobranca_id, mp_cobranca_seq, mp_qr_code, mp_expira_ms
           FROM motoboy_repasse WHERE id_repasse = ?`,
        [idRepasse]
    );
    if (!rows.length) return { ok: false, motivo: 'repasse_nao_encontrado' };
    const rep = rows[0];
    if (String(rep.status).toUpperCase() !== 'PENDENTE_PAGAMENTO') return { ok: false, motivo: 'nao_pendente' };

    if (rep.mp_cobranca_id && rep.mp_qr_code && Number(rep.mp_expira_ms) > Date.now()) {
        return { ok: true, qr: rep.mp_qr_code, expira_ms: Number(rep.mp_expira_ms) };
    }

    // Cobrança antiga vencida: antes de trocar, confere se não foi paga e tenta cancelá-la
    if (rep.mp_cobranca_id) {
        try {
            const conf = await conferirCobrancaRepasse(idRepasse);
            if (conf.confirmado) return { ok: false, motivo: 'ja_paga' };
        } catch (e) {
            // sem como conferir: NÃO cria outra cobrança (o lojista poderia pagar duas vezes)
            throw new Error(`Não foi possível conferir a cobrança anterior no Mercado Pago: ${e.message}`);
        }
        await cancelarPagamentoRepasseMP(rep.mp_cobranca_id, rep.id_motorista); // já vencida/cancelada: tudo bem
    }

    // Trava de criação: só um processo avança a geração
    const seqAtual = Number(rep.mp_cobranca_seq || 0);
    const claim = await executeQuery(
        `UPDATE motoboy_repasse SET mp_cobranca_seq = ?
          WHERE id_repasse = ? AND status = 'PENDENTE_PAGAMENTO' AND mp_cobranca_seq = ?`,
        [seqAtual + 1, idRepasse, seqAtual]
    );
    if (!claim.affectedRows) {
        const outra = await executeQuery('SELECT mp_qr_code, mp_expira_ms FROM motoboy_repasse WHERE id_repasse = ?', [idRepasse]);
        const o = outra[0];
        if (o && o.mp_qr_code && Number(o.mp_expira_ms) > Date.now()) return { ok: true, qr: o.mp_qr_code, expira_ms: Number(o.mp_expira_ms) };
        return { ok: false, motivo: 'criando' };
    }

    let cob;
    try {
        cob = await criarCobrancaPixRepasse(rep, seqAtual + 1);
    } catch (e) {
        const msg = e.definitivo ? e.message : mensagemErroMP(e);
        await executeQuery('UPDATE motoboy_repasse SET erro_mensagem = ? WHERE id_repasse = ?', [`Falha ao gerar a cobrança Pix: ${msg}`.slice(0, 500), idRepasse]);
        console.error(`[RepasseMotoboy] Falha ao gerar a cobrança Pix do repasse ${idRepasse}: ${msg}`);
        throw new Error(msg);
    }

    await executeQuery(
        `UPDATE motoboy_repasse SET mp_cobranca_id = ?, mp_qr_code = ?, mp_expira_ms = ?, mp_split = 1, erro_mensagem = NULL
          WHERE id_repasse = ? AND status = 'PENDENTE_PAGAMENTO'`,
        [cob.id, cob.qr, cob.expiraMs, idRepasse]
    );
    console.log(`[RepasseMotoboy] Cobrança Pix ${cob.id} gerada para o repasse ${idRepasse} (valor_bruto ${Number(rep.valor_bruto).toFixed(2)}).`);
    return { ok: true, qr: cob.qr, expira_ms: cob.expiraMs };
}

// Aplica um pagamento já CONSULTADO NO MERCADO PAGO ao repasse. Só confirma com status approved + dados conferindo.
async function aplicarPagamentoAoRepasse(rep, pag) {
    const statusMP = String(pag.status || '').toLowerCase();
    if (statusMP !== 'approved') return { confirmado: false, statusMP };

    if (String(pag.external_reference || '') !== `repasse_motoboy_${rep.id_repasse}`) {
        console.error(`[RepasseMotoboy] Pagamento ${pag.id} aprovado, mas external_reference "${pag.external_reference}" não é do repasse ${rep.id_repasse}. IGNORADO.`);
        return { confirmado: false, statusMP, divergente: true };
    }
    if (pag.payment_method_id && String(pag.payment_method_id).toLowerCase() !== 'pix') {
        console.error(`[RepasseMotoboy] Pagamento ${pag.id} do repasse ${rep.id_repasse} não é Pix (${pag.payment_method_id}). IGNORADO.`);
        return { confirmado: false, statusMP, divergente: true };
    }
    if (Math.abs(Number(pag.transaction_amount || 0) - Number(rep.valor_bruto)) > 0.01) {
        console.error(`[RepasseMotoboy] Pagamento ${pag.id}: valor ${pag.transaction_amount} diferente do repasse ${rep.id_repasse} (${rep.valor_bruto}). IGNORADO - conferir no Mercado Pago.`);
        return { confirmado: false, statusMP, divergente: true };
    }

    // SPLIT DIRETO (mp_split = 1): o dinheiro já caiu na conta MP do motoboy (a comissão saiu no application_fee).
    // Fecha o repasse como PAGO na hora, sem Payouts.
    if (Number(rep.mp_split) === 1) {
        const rp = await executeQuery(
            `UPDATE motoboy_repasse
                SET status = 'PAGO', mp_payment_id = ?, pix_confirmado_em = NOW(), pago_em = NOW(), erro_mensagem = NULL
              WHERE id_repasse = ? AND status = 'PENDENTE_PAGAMENTO'`,
            [String(pag.id), rep.id_repasse]
        );
        if (rp.affectedRows) {
            console.log(`[RepasseMotoboy] PAGO (split direto): repasse ${rep.id_repasse} | mp_payment_id ${pag.id} | R$ ${Number(pag.transaction_amount).toFixed(2)} direto na conta MP do motoboy`);
        }
        return { confirmado: true, statusMP };
    }

    // Legado (mp_split = 0): cobrança na conta da plataforma; confirma e depois envia o líquido via Payouts.
    const r = await executeQuery(
        `UPDATE motoboy_repasse
            SET status = 'PAGAMENTO_CONFIRMADO', mp_payment_id = ?, pix_confirmado_em = NOW(), erro_mensagem = NULL
          WHERE id_repasse = ? AND status = 'PENDENTE_PAGAMENTO'`,
        [String(pag.id), rep.id_repasse]
    );
    if (r.affectedRows) {
        console.log(`[RepasseMotoboy] Pagamento CONFIRMADO: repasse ${rep.id_repasse} | mp_payment_id ${pag.id} | R$ ${Number(pag.transaction_amount).toFixed(2)}`);
    }
    // envia ao motoboy sem segurar a resposta do webhook (a trava no banco impede envio duplicado)
    executarPayoutRepasse(rep.id_repasse).catch(e => console.error(`[RepasseMotoboy] Erro no envio do repasse ${rep.id_repasse}:`, e.message));
    return { confirmado: true, statusMP };
}

// Confere no Mercado Pago a cobrança de um repasse e, se aprovada, confirma.
async function conferirCobrancaRepasse(idRepasse) {
    const rows = await executeQuery(
        'SELECT id_repasse, id_motorista, status, valor_bruto, mp_cobranca_id, mp_split FROM motoboy_repasse WHERE id_repasse = ?', [idRepasse]
    );
    if (!rows.length) return { encontrado: false, confirmado: false };
    const rep = rows[0];
    const st = String(rep.status).toUpperCase();
    if (st !== 'PENDENTE_PAGAMENTO' || !rep.mp_cobranca_id) {
        return { encontrado: true, confirmado: st === 'PAGAMENTO_CONFIRMADO' || st === 'PAGO', status: st };
    }
    const pag = await consultarPagamentoRepasseMP(rep.mp_cobranca_id, rep.id_motorista);
    const r = await aplicarPagamentoAoRepasse(rep, pag);
    return { encontrado: true, ...r };
}

// Chamado pelo POST /pix/webhook. { tratado: true } = o pagamento era de um repasse (não segue para o fluxo de pedidos).
async function tratarWebhookRepasseMotoboy(mpPaymentId) {
    let rows;
    try {
        await garantirEstruturaCobrancaRepasse();
        rows = await executeQuery(
            'SELECT id_repasse, id_motorista, status, valor_bruto, mp_cobranca_id, mp_split FROM motoboy_repasse WHERE mp_cobranca_id = ? OR mp_payment_id = ? LIMIT 1',
            [mpPaymentId, mpPaymentId]
        );
    } catch (e) {
        // nunca derruba o webhook dos pedidos por causa do módulo de repasse
        console.error('[RepasseMotoboy] Webhook: não foi possível procurar o repasse:', e.message);
        return { tratado: false };
    }
    if (!rows.length) return { tratado: false };

    const pag = await consultarPagamentoRepasseMP(mpPaymentId, rows[0].id_motorista); // erro => 500 => o MP reenvia
    await aplicarPagamentoAoRepasse(rows[0], pag);
    return { tratado: true };
}

// Envia o líquido ao motoboy (Payouts, conta da plataforma) para um repasse PAGAMENTO_CONFIRMADO.
// A trava payout_iniciado_em impede dois envios ao mesmo tempo; o X-Idempotency-Key do MP impede pagar em dobro.
async function executarPayoutRepasse(idRepasse) {
    await garantirEstruturaCobrancaRepasse();
    const claim = await executeQuery(
        `UPDATE motoboy_repasse SET payout_iniciado_em = NOW()
          WHERE id_repasse = ? AND status = 'PAGAMENTO_CONFIRMADO'
            AND (payout_iniciado_em IS NULL OR payout_iniciado_em < DATE_SUB(NOW(), INTERVAL 2 MINUTE))`,
        [idRepasse]
    );
    if (!claim.affectedRows) return { executado: false };

    try {
        const rows = await executeQuery(
            `SELECT r.*, m.chave_pix AS chave_motorista
               FROM motoboy_repasse r
               LEFT JOIN motorista m ON m.id_motorista = r.id_motorista
              WHERE r.id_repasse = ?`,
            [idRepasse]
        );
        if (!rows.length) return { executado: false };
        const rep = rows[0];

        const chave = String(rep.chave_motorista || rep.chave_pix || '').trim();
        if (!chave) {
            throw Object.assign(new Error('Pagamento recebido, mas o motoboy está sem chave Pix cadastrada. Cadastre a chave para o envio sair sozinho.'), { definitivo: true });
        }
        const valor = deCentavos(emCentavos(rep.valor_liquido));
        const resp = await enviarPixMotoboyMP(tokenPlataformaRepasse(), { idRepasse, valor, chave });

        const dados = resp.data || {};
        const statusMP = String((dados.transaction && dados.transaction.status) || dados.status || '').toLowerCase();
        if (['failed', 'rejected', 'cancelled', 'canceled', 'refused', 'denied'].includes(statusMP)) {
            throw Object.assign(new Error(`Transferência recusada pelo Mercado Pago (status ${statusMP}): ${JSON.stringify(dados).slice(0, 300)}`), { definitivo: true });
        }

        await marcarRepassePago(idRepasse, dados.id || (dados.transaction && dados.transaction.id));
        console.log(`[RepasseMotoboy] PAGO: repasse ${idRepasse} -> motorista ${rep.id_motorista} líquido R$ ${valor.toFixed(2)} (comprovante MP ${rep.mp_payment_id})`);
        return { executado: true, pago: true };
    } catch (e) {
        const msg = e.definitivo ? e.message : mensagemErroMP(e);
        if (/invalid signature/i.test(msg)) {
            console.error('[RepasseMotoboy] Mercado Pago recusou a assinatura do Payout. Configure MP_PAYOUT_PRIVATE_KEY. O dinheiro já foi recebido; o envio será repetido.');
        }
        try {
            await executeQuery(
                `UPDATE motoboy_repasse SET erro_mensagem = ? WHERE id_repasse = ? AND status = 'PAGAMENTO_CONFIRMADO'`,
                [msg.slice(0, 500), idRepasse]
            );
        } catch (e2) {
            console.error(`[RepasseMotoboy] Falha ao gravar erro do envio do repasse ${idRepasse}:`, e2.message);
        }
        console.error(`[RepasseMotoboy] Envio ao motoboy FALHOU (repasse ${idRepasse}; pagamento já recebido, será repetido): ${msg}`);
        return { executado: true, pago: false, erro: msg };
    }
}

// Rotina de 2 em 2 min: confere cobranças pendentes (webhook perdido) e repete envios que falharam.
let conferenciaRepassesEmExecucao = false;
async function conferirRepassesMotoboyPendentes() {
    if (conferenciaRepassesEmExecucao) return;
    conferenciaRepassesEmExecucao = true;
    try {
        await garantirEstruturaCobrancaRepasse();
        const aguardando = await executeQuery(
            `SELECT id_repasse FROM motoboy_repasse
              WHERE status = 'PENDENTE_PAGAMENTO' AND mp_cobranca_id IS NOT NULL
              ORDER BY id_repasse DESC LIMIT 50`
        );
        for (const r of aguardando) {
            try { await conferirCobrancaRepasse(r.id_repasse); }
            catch (e) { console.error(`[RepasseMotoboy] Conferência do repasse ${r.id_repasse}:`, e.response ? mensagemErroMP(e) : e.message); }
        }
        const enviar = await executeQuery(
            `SELECT id_repasse FROM motoboy_repasse
              WHERE status = 'PAGAMENTO_CONFIRMADO'
                AND (payout_iniciado_em IS NULL OR payout_iniciado_em < DATE_SUB(NOW(), INTERVAL 10 MINUTE))
              ORDER BY id_repasse LIMIT 50`
        );
        for (const r of enviar) {
            try { await executarPayoutRepasse(r.id_repasse); }
            catch (e) { console.error(`[RepasseMotoboy] Reenvio do repasse ${r.id_repasse}:`, e.message); }
        }
    } catch (e) {
        console.error('[RepasseMotoboy] Erro na conferência periódica:', e.message);
    } finally {
        conferenciaRepassesEmExecucao = false;
    }
}
if (String(process.env.REPASSE_MOTOBOY_CONFERENCIA || 'true').toLowerCase() !== 'false') {
    setInterval(conferirRepassesMotoboyPendentes, 2 * 60 * 1000);
    setTimeout(conferirRepassesMotoboyPendentes, 30 * 1000);
}

// Lista os repasses aguardando pagamento da loja do usuário logado, cada um com a cobrança Pix OFICIAL do Mercado Pago
// (pix_copia_e_cola = QR Code da cobrança; valor_bruto = total a pagar no Pix = líquido do motoboy + comissão).
app.get('/motoboys/repasses-pendentes', token.ValidateJWT, async (req, res) => {
    try {
        const id_estabelecimento = req.id_estabelecimento;
        if (!id_estabelecimento) {
            return res.status(400).json({ error: 'Estabelecimento não identificado no token.' });
        }
        const rows = await executeQuery(
            `SELECT r.*, COALESCE(NULLIF(TRIM(u.nome), ''), 'MOTOBOY') AS nome_motorista
               FROM motoboy_repasse r
               INNER JOIN motorista m ON m.id_motorista = r.id_motorista
               LEFT JOIN usuario u ON u.id_usuario = m.id_usuario
              WHERE r.id_estabelecimento = ? AND r.status = 'PENDENTE_PAGAMENTO'
              ORDER BY r.id_repasse DESC`,
            [id_estabelecimento]
        );

        const repasses = [];
        for (const r of rows) {
            let pix = null;
            let erro_cobranca = null;
            try {
                const c = await garantirCobrancaPixRepasse(r.id_repasse);
                if (!c.ok && c.motivo === 'ja_paga') continue; // acabou de ser paga: sai da lista
                pix = c.ok ? c.qr : null;
            } catch (e) {
                erro_cobranca = e.message;
            }
            const { mp_qr_code, mp_cobranca_seq, mp_expira_ms, payout_iniciado_em, ...resto } = r;
            repasses.push({ ...resto, pix_copia_e_cola: pix, ...(erro_cobranca ? { erro_cobranca } : {}) });
        }
        return res.status(200).json(repasses);
    } catch (e) {
        console.error('[RepasseMotoboy] Erro ao listar repasses pendentes:', e);
        return res.status(500).json({ error: e.message });
    }
});

// Situação do repasse para a tela (polling de 3 s): GET /motoboys/repasses/:id/status
//   pagamento_confirmado = o Mercado Pago aprovou o Pix (mp_payment_id gravado)
//   repasse_concluido    = o líquido já foi enviado ao motoboy (status PAGO)
const ultimaConferenciaRepasse = new Map(); // id_repasse -> timestamp (fallback do webhook, no máx. 1x a cada 12 s)
app.get('/motoboys/repasses/:id/status', token.ValidateJWT, async (req, res) => {
    try {
        const id_estabelecimento = req.id_estabelecimento;
        const idRepasse = Number(req.params.id);
        if (!id_estabelecimento) {
            return res.status(400).json({ error: 'Estabelecimento não identificado no token.' });
        }
        if (!Number.isInteger(idRepasse) || idRepasse <= 0) {
            return res.status(400).json({ error: 'Id de repasse inválido.' });
        }
        await garantirEstruturaCobrancaRepasse();

        const ler = async () => {
            const rows = await executeQuery(
                `SELECT id_repasse, status, valor_bruto, valor_desconto, valor_liquido, mp_cobranca_id, mp_expira_ms,
                        mp_payment_id, erro_mensagem
                   FROM motoboy_repasse WHERE id_repasse = ? AND id_estabelecimento = ?`,
                [idRepasse, id_estabelecimento]
            );
            return rows[0] || null;
        };

        let rep = await ler();
        if (!rep) return res.status(404).json({ error: 'Repasse não encontrado para este estabelecimento.' });

        // Webhook atrasado/perdido: confere direto no Mercado Pago (com limite de frequência)
        if (String(rep.status).toUpperCase() === 'PENDENTE_PAGAMENTO' && rep.mp_cobranca_id) {
            const ultima = ultimaConferenciaRepasse.get(idRepasse) || 0;
            if (Date.now() - ultima >= 12000) {
                ultimaConferenciaRepasse.set(idRepasse, Date.now());
                try { await conferirCobrancaRepasse(idRepasse); }
                catch (e) { console.error(`[RepasseMotoboy] Conferência do repasse ${idRepasse}:`, e.response ? mensagemErroMP(e) : e.message); }
                rep = await ler() || rep;
            }
        }

        const st = String(rep.status).toUpperCase();
        if (st === 'PAGAMENTO_CONFIRMADO') {
            executarPayoutRepasse(idRepasse).catch(e => console.error(`[RepasseMotoboy] Erro no envio do repasse ${idRepasse}:`, e.message));
        }

        const confirmado = st === 'PAGAMENTO_CONFIRMADO' || st === 'PAGO';
        return res.status(200).json({
            id_repasse: idRepasse,
            status: st,
            pagamento_confirmado: confirmado,
            repasse_concluido: st === 'PAGO',
            expirado: st === 'PENDENTE_PAGAMENTO' && Number(rep.mp_expira_ms) > 0 && Number(rep.mp_expira_ms) <= Date.now(),
            mp_payment_id: confirmado ? rep.mp_payment_id : null,
            valor_bruto: Number(rep.valor_bruto || 0),
            valor_desconto: Number(rep.valor_desconto || 0),
            valor_liquido: Number(rep.valor_liquido || 0),
            erro: st === 'PAGAMENTO_CONFIRMADO' ? (rep.erro_mensagem || null) : null
        });
    } catch (e) {
        console.error('[RepasseMotoboy] Erro ao consultar status do repasse:', e);
        return res.status(500).json({ error: 'Erro ao consultar o status do repasse.' });
    }
});

// BAIXA MANUAL DESATIVADA: o repasse só é concluído depois que o Mercado Pago confirma o pagamento do Pix.
// A rota continua existindo apenas para responder 410 a telas antigas ainda abertas (nada é alterado no banco).
app.post('/motoboys/repasses/:id/marcar-pago', token.ValidateJWT, (req, res) => {
    console.warn(`[RepasseMotoboy] Tentativa de baixa manual BLOQUEADA (repasse ${req.params.id}, estab ${req.id_estabelecimento}).`);
    return res.status(410).json({
        error: 'A baixa manual foi desativada. O repasse é concluído automaticamente quando o Mercado Pago confirma o pagamento do Pix.'
    });
});

// Histórico: repasses já pagos ao motoboy (Pix confirmado pelo Mercado Pago) da loja do usuário logado.
// Filtros opcionais (query string), todos aplicados no dia do turno (data_turno; sem a coluna, dia do pagamento):
//   ?mes=YYYY-MM                     um mês inteiro
//   ?data_inicio=YYYY-MM-DD&data_fim=YYYY-MM-DD   período personalizado (ignorados se vier "mes")
//   ?id_motorista=N                  só um motoboy
//   ?limite=N                        máximo de linhas (padrão 1000, teto 2000)
// Cada linha traz também "dia_ref" (YYYY-MM-DD) já calculado no servidor, sem deslocamento de fuso.
app.get('/motoboys/repasses-pagos', token.ValidateJWT, async (req, res) => {
    try {
        const id_estabelecimento = req.id_estabelecimento;
        if (!id_estabelecimento) {
            return res.status(400).json({ error: 'Estabelecimento não identificado no token.' });
        }

        const cols = await obterColunas('motoboy_repasse');
        const exprDia = cols.has('data_turno') ? 'COALESCE(r.data_turno, DATE(r.pago_em))' : 'DATE(r.pago_em)';

        const reDia = /^\d{4}-\d{2}-\d{2}$/;
        const q = req.query || {};
        let inicio = null;
        let fim = null;
        if (/^\d{4}-(0[1-9]|1[0-2])$/.test(String(q.mes || ''))) {
            const [ano, mesNum] = String(q.mes).split('-').map(Number);
            inicio = `${q.mes}-01`;
            fim = `${q.mes}-${pad2(new Date(Date.UTC(ano, mesNum, 0)).getUTCDate())}`;
        } else {
            if (q.data_inicio !== undefined && q.data_inicio !== '') {
                if (!reDia.test(String(q.data_inicio))) return res.status(400).json({ error: 'data_inicio inválida (use YYYY-MM-DD).' });
                inicio = String(q.data_inicio);
            }
            if (q.data_fim !== undefined && q.data_fim !== '') {
                if (!reDia.test(String(q.data_fim))) return res.status(400).json({ error: 'data_fim inválida (use YYYY-MM-DD).' });
                fim = String(q.data_fim);
            }
        }
        if (inicio && fim && inicio > fim) {
            return res.status(400).json({ error: 'A data inicial não pode ser maior que a data final.' });
        }

        const where = ['r.id_estabelecimento = ?', "r.status = 'PAGO'"];
        const params = [id_estabelecimento];
        if (inicio) { where.push(`${exprDia} >= ?`); params.push(inicio); }
        if (fim) { where.push(`${exprDia} <= ?`); params.push(fim); }

        if (q.id_motorista !== undefined && q.id_motorista !== '') {
            const idMot = Number(q.id_motorista);
            if (!Number.isInteger(idMot) || idMot <= 0) return res.status(400).json({ error: 'id_motorista inválido.' });
            where.push('r.id_motorista = ?');
            params.push(idMot);
        }

        let limite = parseInt(q.limite, 10);
        if (!Number.isFinite(limite) || limite <= 0) limite = 1000;
        limite = Math.min(limite, 2000);

        const rows = await executeQuery(
            `SELECT r.*, COALESCE(NULLIF(TRIM(u.nome), ''), 'MOTOBOY') AS nome_motorista,
                    DATE_FORMAT(${exprDia}, '%Y-%m-%d') AS dia_ref
               FROM motoboy_repasse r
               INNER JOIN motorista m ON m.id_motorista = r.id_motorista
               LEFT JOIN usuario u ON u.id_usuario = m.id_usuario
              WHERE ${where.join(' AND ')}
              ORDER BY ${exprDia} DESC, r.id_repasse DESC
              LIMIT ${limite}`,
            params
        );
        return res.status(200).json(rows);
    } catch (e) {
        console.error('[RepasseMotoboy] Erro ao listar repasses pagos:', e);
        return res.status(500).json({ error: e.message });
    }
});

// ===================================================================================
// INTEGRAÇÃO MERCADO PAGO DO MOTOBOY (OAuth) - o repasse cai direto na conta MP dele, com split (application_fee)
//   GET    /motoboy/integracoes/mercadopago/status    (JWT) -> { conectado, mp_user_id, mp_conectado_em }
//   GET    /motoboy/integracoes/mercadopago/conectar  (JWT) -> { url } (OAuth do MP; state = mb_<id_motorista>_<aleatório>)
//   GET    /integracoes/mercadopago/callback          (público, chamado pelo MP) -> grava os tokens e redireciona
//   DELETE /motoboy/integracoes/mercadopago           (JWT) -> limpa os campos mp_*
// Variáveis: MP_CLIENT_ID, MP_CLIENT_SECRET (app OAuth da plataforma), MP_OAUTH_REDIRECT_URI (opcional; padrão
//   <URL pública da API>/integracoes/mercadopago/callback - precisa estar cadastrada no app do MP),
//   MOTOBOY_PORTAL_URL (base do portal do motoboy para o redirect final /motoboy-integracoes?mp=ok).
// ===================================================================================
let tabelaOAuthStateOk = false;
async function garantirTabelaOAuthState() {
    if (tabelaOAuthStateOk) return;
    await executeQuery(
        `CREATE TABLE IF NOT EXISTS mp_oauth_state (
            state VARCHAR(120) NOT NULL,
            id_motorista INT NULL DEFAULT NULL,
            expira_em DATETIME NOT NULL,
            criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (state)
        )`
    );
    const cols = await executeQuery('SHOW COLUMNS FROM `mp_oauth_state`');
    const nomes = new Set(cols.map(c => c.Field));
    if (!nomes.has('id_motorista')) await executeQuery('ALTER TABLE `mp_oauth_state` ADD COLUMN `id_motorista` INT NULL DEFAULT NULL');
    if (!nomes.has('expira_em')) await executeQuery('ALTER TABLE `mp_oauth_state` ADD COLUMN `expira_em` DATETIME NULL DEFAULT NULL');
    cacheColunas.delete('mp_oauth_state');
    tabelaOAuthStateOk = true;
}

async function motoristaDoUsuarioMP(idUsuario) {
    if (!idUsuario) return null;
    const rows = await executeQuery(
        `SELECT id_motorista, id_estabelecimento, mp_access_token, mp_user_id, mp_conectado_em
           FROM motorista WHERE id_usuario = ? LIMIT 1`,
        [idUsuario]
    );
    return rows[0] || null;
}

function urlRedirectOAuthMotoboy() {
    const fixa = String(process.env.MP_OAUTH_REDIRECT_URI || '').trim();
    if (fixa) return fixa;
    const base = urlPublicaDaApi();
    return base ? `${base}/integracoes/mercadopago/callback` : '';
}

function urlPortalMotoboy(query) {
    const base = String(process.env.MOTOBOY_PORTAL_URL || process.env.PORTAL_URL || '').trim().replace(/\/+$/, '');
    return `${base}/motoboy-integracoes?${query}`;
}

app.get('/motoboy/integracoes/mercadopago/status', token.ValidateJWT, async (req, res) => {
    try {
        const mot = await motoristaDoUsuarioMP(req.id_usuario);
        if (!mot) return res.status(404).json({ error: 'Motoboy não encontrado para este usuário.' });
        return res.status(200).json({
            conectado: Boolean(mot.mp_access_token),
            mp_user_id: mot.mp_user_id || null,
            mp_conectado_em: mot.mp_conectado_em || null
        });
    } catch (e) {
        console.error('[MotoboyMP] Erro ao consultar status da integração:', e);
        return res.status(500).json({ error: 'Erro ao consultar a integração com o Mercado Pago.' });
    }
});

app.get('/motoboy/integracoes/mercadopago/conectar', token.ValidateJWT, async (req, res) => {
    try {
        if (!process.env.MP_CLIENT_ID || !process.env.MP_CLIENT_SECRET) {
            return res.status(500).json({ error: 'MP_CLIENT_ID / MP_CLIENT_SECRET não configurados no servidor.' });
        }
        const redirectUri = urlRedirectOAuthMotoboy();
        if (!redirectUri) {
            return res.status(500).json({ error: 'URL pública da API não configurada (defina API_PUBLIC_URL ou MP_OAUTH_REDIRECT_URI).' });
        }
        const mot = await motoristaDoUsuarioMP(req.id_usuario);
        if (!mot) return res.status(404).json({ error: 'Motoboy não encontrado para este usuário.' });

        await garantirTabelaOAuthState();
        const state = `mb_${mot.id_motorista}_${require('crypto').randomBytes(16).toString('hex')}`;
        await executeQuery('DELETE FROM mp_oauth_state WHERE expira_em < NOW()');

        const colsState = await obterColunas('mp_oauth_state');
        const campos = ['state', 'id_motorista'];
        const valores = [state, mot.id_motorista];
        if (colsState.has('id_estabelecimento')) { campos.push('id_estabelecimento'); valores.push(mot.id_estabelecimento || null); }
        await executeQuery(
            `INSERT INTO mp_oauth_state (${campos.map(c => `\`${c}\``).join(', ')}, \`expira_em\`)
             VALUES (${campos.map(() => '?').join(', ')}, DATE_ADD(NOW(), INTERVAL 15 MINUTE))`,
            valores
        );

        const url = 'https://auth.mercadopago.com.br/authorization?' + new URLSearchParams({
            client_id: String(process.env.MP_CLIENT_ID),
            response_type: 'code',
            platform_id: 'mp',
            prompt: 'login',
            state,
            redirect_uri: redirectUri
        }).toString();
        return res.status(200).json({ url });
    } catch (e) {
        console.error('[MotoboyMP] Erro ao gerar a URL de conexão:', e);
        return res.status(500).json({ error: 'Erro ao gerar a conexão com o Mercado Pago.' });
    }
});

app.get('/integracoes/mercadopago/callback', async (req, res, next) => {
    const state = String(req.query.state || '');
    console.log('[MotoboyMP] Callback recebido:', { temCode: Boolean(req.query.code), erro: req.query.error || null, stateMotoboy: state.startsWith('mb_') });
    if (!state.startsWith('mb_')) {
        return next(); // não é motoboy: segue para a conexão da loja
    }
    const code = String(req.query.code || '');
    if (req.query.error || !code) {
        console.warn('[MotoboyMP] Callback sem code (autorização negada?):', req.query.error || 'sem code');
        return res.redirect(urlPortalMotoboy('mp=erro'));
    }
    try {
        await garantirTabelaOAuthState();
        const st = await executeQuery(
            'SELECT id_motorista FROM mp_oauth_state WHERE state = ? AND expira_em >= NOW() LIMIT 1', [state]
        );
        if (!st.length || !st[0].id_motorista) {
            console.warn('[MotoboyMP] State expirado ou não encontrado.');
            return res.redirect(urlPortalMotoboy('mp=expirado'));
        }
        const idMotorista = st[0].id_motorista;

        const r = await axios.post('https://api.mercadopago.com/oauth/token', {
            client_id: process.env.MP_CLIENT_ID,
            client_secret: process.env.MP_CLIENT_SECRET,
            grant_type: 'authorization_code',
            code,
            redirect_uri: urlRedirectOAuthMotoboy()
        }, { headers: { 'Content-Type': 'application/json' }, timeout: 20000 });

        const d = r.data || {};
        if (!d.access_token) throw new Error('O Mercado Pago não devolveu o access_token.');
        // TRAVA CRUZADA: a conta não pode ser da loja nem de outro entregador
        const mpUserId = String(d.user_id || String(d.access_token).split('-').pop() || '').trim();
        if (!/^\d+$/.test(mpUserId)) throw new Error('Não foi possível identificar a conta Mercado Pago.');

        const colsEstabMP = await obterColunas('estabelecimento');
        const filtros = ["SUBSTRING_INDEX(mp_access_token, '-', -1) = ?"];
        if (colsEstabMP.has('mp_user_id')) filtros.push('mp_user_id = ?');
        const daLoja = await executeQuery(
            `SELECT id_estabelecimento FROM estabelecimento WHERE ${filtros.join(' OR ')} LIMIT 1`,
            filtros.map(() => mpUserId)
        );
        if (daLoja.length) {
            console.warn(`[MP OAuth Motoboy] Bloqueado: conta ${mpUserId} já vinculada à loja ${daLoja[0].id_estabelecimento} (motorista ${idMotorista})`);
            await executeQuery('DELETE FROM mp_oauth_state WHERE state = ?', [state]);
            return res.redirect(urlPortalMotoboy('mp=erro_conta_loja'));
        }
        const deOutro = await executeQuery(
            'SELECT id_motorista FROM motorista WHERE mp_user_id = ? AND id_motorista <> ? LIMIT 1',
            [mpUserId, idMotorista]
        );
        if (deOutro.length) {
            console.warn(`[MP OAuth Motoboy] Bloqueado: conta ${mpUserId} já vinculada ao motorista ${deOutro[0].id_motorista}`);
            await executeQuery('DELETE FROM mp_oauth_state WHERE state = ?', [state]);
            return res.redirect(urlPortalMotoboy('mp=erro_conta_em_uso'));
        }

        await executeQuery(
            `UPDATE motorista
                SET mp_access_token = ?, mp_refresh_token = ?, mp_user_id = ?, mp_conectado_em = NOW()
              WHERE id_motorista = ?`,
            [d.access_token, d.refresh_token || null, mpUserId, idMotorista]
        );
        await executeQuery('DELETE FROM mp_oauth_state WHERE state = ?', [state]);
        console.log(`[MotoboyMP] Motoboy ${idMotorista} conectou a conta Mercado Pago (user_id ${d.user_id}).`);
        return res.redirect(urlPortalMotoboy('mp=ok'));
    } catch (e) {
        console.error('[MotoboyMP] Erro no callback OAuth:', e.response ? JSON.stringify(e.response.data) : e.message);
        return res.redirect(urlPortalMotoboy('mp=erro'));
    }
});

// Depois do callback do motoboy, para o state mb_ nunca cair na rota da loja
registrarRotasMercadoPago(app);

app.delete('/motoboy/integracoes/mercadopago', token.ValidateJWT, async (req, res) => {
    try {
        const mot = await motoristaDoUsuarioMP(req.id_usuario);
        if (!mot) return res.status(404).json({ error: 'Motoboy não encontrado para este usuário.' });
        await executeQuery(
            `UPDATE motorista
                SET mp_access_token = NULL, mp_refresh_token = NULL, mp_user_id = NULL, mp_conectado_em = NULL
              WHERE id_motorista = ?`,
            [mot.id_motorista]
        );
        return res.status(200).json({ conectado: false });
    } catch (e) {
        console.error('[MotoboyMP] Erro ao desconectar:', e);
        return res.status(500).json({ error: 'Erro ao desconectar o Mercado Pago.' });
    }
});

// Situação da chave Pix dos motoboys da loja (alerta do módulo financeiro) + entregas ainda sem repasse.
// chave_status: 'OK' | 'SEM_CHAVE' | 'INVALIDA'. A chave completa nunca sai daqui (só os 4 últimos caracteres).
app.get('/motoboys/pix-status', token.ValidateJWT, async (req, res) => {
    try {
        const id_estabelecimento = req.id_estabelecimento;
        if (!id_estabelecimento) {
            return res.status(400).json({ error: 'Estabelecimento não identificado no token.' });
        }
        const corteBase = /^\d{4}-\d{2}-\d{2}$/.test(String(process.env.REPASSE_MOTOBOY_DATA_INICIO || ''))
            ? process.env.REPASSE_MOTOBOY_DATA_INICIO
            : formatarDataUTC(new Date(Date.now() - 30 * 86400000));
        const corte = `${corteBase} 00:00:00`;

        const rows = await executeQuery(
            `SELECT m.id_motorista,
                    COALESCE(NULLIF(TRIM(u.nome), ''), 'MOTOBOY') AS nome,
                    m.chave_pix,
                    (m.mp_access_token IS NOT NULL AND m.mp_access_token <> '') AS mp_conectado,
                    (SELECT COUNT(*) FROM pedido p
                      WHERE p.id_estabelecimento = m.id_estabelecimento AND p.id_motorista = m.id_motorista
                        AND p.status = 'F' AND p.vl_entrega > 0 AND p.id_repasse_motoboy IS NULL AND p.dt_pedido >= ?) AS entregas_sem_repasse,
                    (SELECT COALESCE(SUM(p.vl_entrega), 0) FROM pedido p
                      WHERE p.id_estabelecimento = m.id_estabelecimento AND p.id_motorista = m.id_motorista
                        AND p.status = 'F' AND p.vl_entrega > 0 AND p.id_repasse_motoboy IS NULL AND p.dt_pedido >= ?) AS valor_sem_repasse
               FROM motorista m
               LEFT JOIN usuario u ON u.id_usuario = m.id_usuario
              WHERE m.id_estabelecimento = ?
              ORDER BY nome`,
            [corte, corte, id_estabelecimento]
        );

        const lista = rows.map(r => {
            const chave = String(r.chave_pix || '').trim();
            let chave_status = 'OK';
            if (!chave) {
                chave_status = 'SEM_CHAVE';
            } else {
                // mesma regra do envio (Payouts): CPF, CNPJ, e-mail ou telefone
                if (!classificarChavePix(chave)) chave_status = 'INVALIDA';
            }
            return {
                id_motorista: r.id_motorista,
                nome: r.nome,
                chave_status,
                chave_final: chave ? chave.slice(-4) : null,
                mp_conectado: Boolean(Number(r.mp_conectado)),
                entregas_sem_repasse: Number(r.entregas_sem_repasse || 0),
                valor_sem_repasse: Number(r.valor_sem_repasse || 0)
            };
        });
        return res.status(200).json(lista);
    } catch (e) {
        console.error('[RepasseMotoboy] Erro ao consultar situação do Pix dos motoboys:', e);
        return res.status(500).json({ error: e.message });
    }
});

// ===================================================================================
// BOTÃO "PAGAR MOTOBOY" DO PDV (Delphi)
// GET /motoboys/botao-pagamento  (JWT) -> { exibir, motivo, ... }
// O Delphi consulta a cada ~1 min (fora da thread principal) e mostra/esconde o botão.
// exibir = true somente se TODAS as condições forem verdadeiras:
//   1) loja FECHADA agora (mesma regra do cardápio digital: carregarHorariosSemana + avaliarHorarioAgora);
//   2) nenhum pedido em aberto no turno atual (qualquer status fora de 'F'/'C'; ver nota do 'W' abaixo);
//   3) existe repasse PENDENTE_PAGAMENTO, OU entrega finalizada ('F', vl_entrega > 0) do turno
//      ainda sem repasse (id_repasse_motoboy IS NULL).
// Turno atual = janelaDoTurnoMotoboy (vira a madrugada: sex 18:30-01:30 vale até 01:30 de sábado).
// dt_pedido é horário LOCAL da loja (mesma convenção da rotina de repasse).
// Nota do 'W' (Pix aguardando pagamento): só conta como "em aberto" dentro da validade do QR Code
// (PIX_EXPIRA_MINUTOS + 15 min); um Pix abandonado e nunca pago não trava o botão para sempre.
// ===================================================================================
app.get('/motoboys/botao-pagamento', token.ValidateJWT, async (req, res) => {
    try {
        const id_estabelecimento = req.id_estabelecimento;
        if (!id_estabelecimento) {
            return res.status(400).json({ error: 'Estabelecimento não identificado no token.' });
        }

        const lojas = await executeQuery(
            `SELECT horario_abertura, horario_fechamento, COALESCE(fuso_horario_cidade, -3) AS fuso
               FROM estabelecimento WHERE id_estabelecimento = ?`,
            [id_estabelecimento]
        );
        if (!lojas.length) {
            return res.status(404).json({ error: 'Estabelecimento não encontrado.' });
        }
        const loja = lojas[0];
        const fusoNum = Number(loja.fuso);
        const fuso = Number.isFinite(fusoNum) ? fusoNum : -3;

        const semana = await carregarHorariosSemana(id_estabelecimento, loja.horario_abertura, loja.horario_fechamento);

        // 1) Loja fechada agora? (sem nenhum turno configurado na semana, não há o que pagar: fica escondido)
        if (!semana.some(d => dadosTurno(d))) {
            return res.status(200).json({ exibir: false, motivo: 'sem_horario_configurado' });
        }
        if (avaliarHorarioAgora(semana, agoraNoFuso(fuso)).aberto) {
            return res.status(200).json({ exibir: false, motivo: 'loja_aberta' });
        }

        // 2) Pedidos em aberto no turno atual
        const jan = janelaDoTurnoMotoboy(semana, fuso);
        const iniTurno = mbParaMysql(jan.ini);
        const agoraLoja = new Date(Date.now() + fuso * 3600000);
        const minutosPix = (PIX_EXPIRA_MINUTOS > 0 ? PIX_EXPIRA_MINUTOS : 24 * 60) + 15;
        const limitePixW = mbParaMysql(new Date(agoraLoja.getTime() - minutosPix * 60000));

        const abertos = await executeQuery(
            `SELECT COUNT(*) AS qtd
               FROM pedido
              WHERE id_estabelecimento = ?
                AND dt_pedido >= ?
                AND (COALESCE(status, '') NOT IN ('F', 'C', 'W')
                     OR (status = 'W' AND dt_pedido >= ?))`,
            [id_estabelecimento, iniTurno, limitePixW]
        );
        const pedidosAbertos = Number(abertos[0].qtd || 0);
        if (pedidosAbertos > 0) {
            return res.status(200).json({ exibir: false, motivo: 'pedidos_em_aberto', pedidos_abertos: pedidosAbertos });
        }

        // 3) Repasse pendente ou entregas finalizadas do turno ainda não pagas
        const pend = await executeQuery(
            `SELECT COUNT(*) AS qtd, COALESCE(SUM(valor_liquido), 0) AS total
               FROM motoboy_repasse
              WHERE id_estabelecimento = ? AND status = 'PENDENTE_PAGAMENTO'`,
            [id_estabelecimento]
        );
        const sem = await executeQuery(
            `SELECT COUNT(*) AS qtd, COALESCE(SUM(vl_entrega), 0) AS total
               FROM pedido
              WHERE id_estabelecimento = ? AND status = 'F' AND vl_entrega > 0
                AND id_repasse_motoboy IS NULL AND dt_pedido >= ?`,
            [id_estabelecimento, iniTurno]
        );
        const repassesPendentes = Number(pend[0].qtd || 0);
        const entregasSemRepasse = Number(sem[0].qtd || 0);
        const exibir = repassesPendentes > 0 || entregasSemRepasse > 0;

        return res.status(200).json({
            exibir,
            motivo: exibir ? 'pagamento_pendente' : 'tudo_pago',
            pedidos_abertos: 0,
            repasses_pendentes: repassesPendentes,
            valor_repasses_pendentes: Number(pend[0].total || 0),
            entregas_sem_repasse: entregasSemRepasse,
            valor_entregas_sem_repasse: Number(sem[0].total || 0)
        });
    } catch (e) {
        console.error('[RepasseMotoboy] Erro em /motoboys/botao-pagamento:', e);
        return res.status(500).json({ error: e.message });
    }
});

// ===================================================================================
// MÓDULO MOTOBOY (perfil do motoboy logado)
//   GET   /motoboy/meu-perfil     dados do motoboy + resumo e pedidos do turno atual
//   PATCH /motoboy/status         { status_trabalho: 'online' | 'offline' }
//   PATCH /motoboy/chave-pix      { chave_pix, tipo_chave? }  (tipo_chave: CPF | CELULAR | EMAIL | ALEATORIA)
//   GET   /motoboy/meus-repasses  últimos 30 repasses do motoboy
// Todas filtram só pelo motorista vinculado ao usuário do token (motorista.id_usuario = req.id_usuario).
// Reaproveita: executeQuery, getMotoristaDoToken, carregarHorariosSemana, dadosTurno,
//              obterColunas, emCentavos/deCentavos e REPASSE_MOTOBOY_DESCONTO_PERCENTUAL.
// dt_pedido é tratado como horário LOCAL da loja (mesma convenção da rotina de repasse).
// ===================================================================================
const MOTOBOY_SEM_VINCULO = { error: "Nenhum motoboy vinculado a este usuário." };

function mbPad(n) { return String(n).padStart(2, "0"); }
// Date "relógio da loja" (campos UTC) -> 'YYYY-MM-DD HH:MM:SS'
function mbParaMysql(d) {
    return `${d.getUTCFullYear()}-${mbPad(d.getUTCMonth() + 1)}-${mbPad(d.getUTCDate())} ` +
           `${mbPad(d.getUTCHours())}:${mbPad(d.getUTCMinutes())}:${mbPad(d.getUTCSeconds())}`;
}
function mbParaHM(d) { return `${mbPad(d.getUTCHours())}:${mbPad(d.getUTCMinutes())}`; }

// Janela [ini, fim) do turno atual no relógio da loja, respeitando virada de madrugada.
// 1) turno de ontem que cruza a meia-noite e ainda está aberto
// 2) turno de hoje, se já abriu (depois de fechar continua mostrando o turno que acabou)
// 3) hoje ainda não abriu: mostra o último turno de ontem (se houve); senão o de hoje
// 4) sem horário cadastrado: o dia corrente da loja
function janelaDoTurnoMotoboy(semana, fusoCidade) {
    const f = Number(fusoCidade);
    const fuso = Number.isFinite(f) ? f : -3;
    const agora = new Date(Date.now() + fuso * 3600000);
    const base = Date.UTC(agora.getUTCFullYear(), agora.getUTCMonth(), agora.getUTCDate());
    const hoje = agora.getUTCDay();

    const monta = (diaBase, dia) => {
        const t = dadosTurno(dia);
        if (!t) return null;
        const ini = diaBase + t.abre * 1000;
        const fim = diaBase + t.fecha * 1000 + (t.cruza ? 86400000 : 0);
        return { ini: new Date(ini), fim: new Date(fim), definido: true };
    };

    const jOntem = monta(base - 86400000, semana[(hoje + 6) % 7]);
    if (jOntem && agora >= jOntem.ini && agora < jOntem.fim) return jOntem;

    const jHoje = monta(base, semana[hoje]);
    if (jHoje && agora >= jHoje.ini) return jHoje;
    if (jOntem) return jOntem;
    if (jHoje) return jHoje;

    return { ini: new Date(base), fim: new Date(base + 86400000), definido: false };
}

// Normaliza a chave Pix. tipo (opcional) resolve a ambiguidade CPF x celular de 11 dígitos.
function normalizarChavePixMotoboy(raw, tipo) {
    const v = String(raw || "").trim();
    if (!v) return null;
    const t = String(tipo || "").toUpperCase();

    if (v.includes("@")) return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v.toLowerCase() : null;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return v.toLowerCase();
    if (/[a-z]/i.test(v)) return null;

    const d = v.replace(/\D/g, "");
    if (t === "EMAIL" || t === "ALEATORIA") return null; // tipo declarado não bate com o conteúdo

    if (d.length === 11) {
        if (t === "CELULAR") return `+55${d}`;
        if (t === "CPF") return cpfValido(d) ? d : null;
        return cpfValido(d) ? d : `+55${d}`; // sem tipo: CPF válido vira CPF, senão celular
    }
    if (d.length === 14) return t === "CELULAR" ? null : d;
    if (d.length === 10) return t === "CPF" ? null : `+55${d}`;
    if ((d.length === 12 || d.length === 13) && d.startsWith("55")) return t === "CPF" ? null : `+${d}`;
    return null;
}

// ---------------------------------------------------------------------------
// GET /motoboy/meu-perfil
// ---------------------------------------------------------------------------
app.get("/motoboy/meu-perfil", token.ValidateJWT, async (req, res) => {
    try {
        const mot = await getMotoristaDoToken(req);
        if (!mot) return res.status(404).json(MOTOBOY_SEM_VINCULO);

        const u = await executeQuery("SELECT nome FROM usuario WHERE id_usuario = ? LIMIT 1", [req.id_usuario]);
        const lojaRows = await executeQuery(
            `SELECT nome, latitude, longitude, fuso_horario_cidade, horario_abertura, horario_fechamento
               FROM estabelecimento WHERE id_estabelecimento = ? LIMIT 1`,
            [mot.id_estabelecimento]
        );
        const loja = lojaRows[0] || {};

        const semana = await carregarHorariosSemana(mot.id_estabelecimento, loja.horario_abertura, loja.horario_fechamento);
        const jan = janelaDoTurnoMotoboy(semana, loja.fuso_horario_cidade);

        const pedidos = await executeQuery(
            `SELECT id_pedido, nome_cliente, endereco_entrega, rota, fone_cliente, vl_entrega, vl_total,
                    forma_pagamento, status, id_repasse_motoboy,
                    DATE_FORMAT(dt_pedido, '%Y-%m-%d %H:%i:%s') AS dt_pedido
               FROM pedido
              WHERE id_motorista = ? AND id_estabelecimento = ?
                AND COALESCE(status, '') NOT IN ('C', 'W')
                AND dt_pedido >= ? AND dt_pedido < ?
              ORDER BY (COALESCE(pedido.status, '') = 'F') ASC, pedido.dt_pedido ASC, pedido.id_pedido ASC`,
            [mot.id_motorista, mot.id_estabelecimento, mbParaMysql(jan.ini), mbParaMysql(jan.fim)]
        );

        const localizacoes = await resolverLocalizacoes(pedidos, loja, mot.id_estabelecimento);

        const concluidas = pedidos.filter((p) => p.status === "F");
        const andamento = pedidos.filter((p) => p.status !== "F");

        const pct = REPASSE_MOTOBOY_DESCONTO_VALIDO ? REPASSE_MOTOBOY_DESCONTO_PERCENTUAL : 2;
        const bruto = deCentavos(concluidas.reduce((s, p) => s + emCentavos(p.vl_entrega), 0));
        const desconto = Number((bruto * (pct / 100)).toFixed(2));
        const liquido = Number((bruto - desconto).toFixed(2));

        return res.status(200).json({
            motorista: {
                id_motorista: mot.id_motorista,
                nome: (u[0] && u[0].nome) || "",
                placa: mot.placa || null,
                modelo_moto: mot.modelo_moto || null,
                chave_pix: mot.chave_pix || null,
                telefone: mot.telefone || null,
                status_trabalho: mot.status_trabalho,
                modo_cobranca: mot.modo_cobranca,
                valor_km: num(mot.valor_km),
                valor_fixo: num(mot.valor_fixo),
                usa_zonas: !!mot.usa_zonas
            },
            estabelecimento: {
                nome: loja.nome || "",
                latitude: loja.latitude ?? null,
                longitude: loja.longitude ?? null
            },
            turno: {
                janela: jan.definido ? { inicio: mbParaHM(jan.ini), fim: mbParaHM(jan.fim) } : null,
                qtd_concluidas: concluidas.length,
                qtd_andamento: andamento.length,
                valor_bruto: bruto,
                valor_desconto: desconto,
                valor_liquido: liquido,
                desconto_percentual: pct,
                // aliases dos nomes da 1ª versão do módulo (pode remover se o front usa só os de cima)
                qtd_entregas_concluidas: concluidas.length,
                qtd_entregas_andamento: andamento.length,
                valor_bruto_turno: bruto,
                valor_desconto_turno: desconto,
                valor_liquido_turno: liquido
            },
            pedidos: pedidos.map((p) => ({
                id_pedido: p.id_pedido,
                nome_cliente: p.nome_cliente,
                endereco_entrega: p.endereco_entrega,
                fone_cliente: p.fone_cliente,
                vl_entrega: num(p.vl_entrega),
                vl_total: num(p.vl_total),
                forma_pagamento: p.forma_pagamento,
                rota: p.rota || null,
                localizacao: localizacoes.get(p.id_pedido) || null,
                status: p.status,
                dt_pedido: p.dt_pedido,
                repassado: !!p.id_repasse_motoboy
            })),
            entregas: pedidos.map((p) => ({
                id_pedido: p.id_pedido,
                nome_cliente: p.nome_cliente,
                endereco_entrega: p.endereco_entrega,
                fone_cliente: p.fone_cliente,
                vl_entrega: num(p.vl_entrega),
                vl_total: num(p.vl_total),
                forma_pagamento: p.forma_pagamento,
                rota: p.rota || null,
                localizacao: localizacoes.get(p.id_pedido) || null,
                status: p.status,
                dt_pedido: p.dt_pedido,
                repassado: !!p.id_repasse_motoboy
            }))
        });

    } catch (e) {
        console.error("GET /motoboy/meu-perfil:", e.message);
        return res.status(500).json({ error: "Erro ao carregar o perfil do motoboy." });
    }
});

// Quando o motoboy fica online, assume os pedidos de ENTREGA do turno atual que ficaram sem motoboy
// (ex.: cliente pediu às 18h00 e o primeiro motoboy só ficou online às 19h).
// Um único UPDATE com "id_motorista IS NULL" é atômico: se dois motoboys ficarem online ao mesmo tempo,
// o primeiro leva os pedidos e o segundo não encontra mais nada. Nunca derruba a troca de status.
async function atribuirPedidosSemMotoboyAoFicarOnline(mot) {
    try {
        const lojaRows = await executeQuery(
            `SELECT fuso_horario_cidade, horario_abertura, horario_fechamento
               FROM estabelecimento WHERE id_estabelecimento = ? LIMIT 1`,
            [mot.id_estabelecimento]
        );
        const loja = lojaRows[0] || {};
        const semana = await carregarHorariosSemana(mot.id_estabelecimento, loja.horario_abertura, loja.horario_fechamento);
        const jan = janelaDoTurnoMotoboy(semana, loja.fuso_horario_cidade);

        const r = await executeQuery(
            `UPDATE pedido
                SET id_motorista = ?
              WHERE id_estabelecimento = ?
                AND id_motorista IS NULL
                AND id_repasse_motoboy IS NULL
                AND COALESCE(status, '') NOT IN ('C')
                AND (vl_entrega > 0 OR UPPER(TRIM(COALESCE(local_consumo, ''))) IN ('ENTREGA', 'DELIVERY'))
                AND dt_pedido >= ? AND dt_pedido < ?`,
            [mot.id_motorista, mot.id_estabelecimento, mbParaMysql(jan.ini), mbParaMysql(jan.fim)]
        );
        const n = r.affectedRows || 0;
        if (n > 0) console.log(`[Motoboy] ${n} pedido(s) sem motoboy atribuído(s) ao motorista ${mot.id_motorista} ao ficar online.`);
        return n;
    } catch (e) {
        console.error(`[Motoboy] Falha ao atribuir pedidos sem motoboy (motorista ${mot.id_motorista}):`, e.message);
        return 0;
    }
}

// ---------------------------------------------------------------------------
// PATCH /motoboy/status  { status_trabalho: 'online' | 'offline' }
// ---------------------------------------------------------------------------
app.patch("/motoboy/status", token.ValidateJWT, async (req, res) => {
    try {
        const status = String((req.body && req.body.status_trabalho) || "").toLowerCase();
        if (!["online", "offline"].includes(status)) {
            return res.status(400).json({ error: "status_trabalho deve ser 'online' ou 'offline'." });
        }

        const mot = await getMotoristaDoToken(req);
        if (!mot) return res.status(404).json(MOTOBOY_SEM_VINCULO);

        await executeQuery("UPDATE motorista SET status_trabalho = ? WHERE id_motorista = ?", [status, mot.id_motorista]);

        // Ficou online: pedidos de entrega do turno atual ainda sem motoboy passam a ser dele.
        let pedidosAssumidos = 0;
        if (status === "online") {
            pedidosAssumidos = await atribuirPedidosSemMotoboyAoFicarOnline(mot);
        }

        const semPix = status === "online" && !String(mot.chave_pix || "").trim();
        return res.status(200).json({
            ok: true,
            status_trabalho: status,
            pedidos_assumidos: pedidosAssumidos,
            aviso_sem_pix: semPix,
            aviso: semPix
                ? "Você está online, mas ainda não tem chave Pix cadastrada. Cadastre em Meus Repasses & Pix para receber seus pagamentos."
                : null
        });
    } catch (e) {
        console.error("PATCH /motoboy/status:", e.message);
        return res.status(500).json({ error: "Erro ao alterar o status." });
    }
});

// ---------------------------------------------------------------------------
// PATCH /motoboy/chave-pix  { chave_pix, tipo_chave? }
// ---------------------------------------------------------------------------
app.patch("/motoboy/chave-pix", token.ValidateJWT, async (req, res) => {
    try {
        const body = req.body || {};
        const chave = normalizarChavePixMotoboy(body.chave_pix, body.tipo_chave);
        if (!chave) {
            return res.status(400).json({
                error: "Chave Pix inválida. Use CPF, CNPJ, celular com DDD, e-mail ou chave aleatória."
            });
        }

        const mot = await getMotoristaDoToken(req);
        if (!mot) return res.status(404).json(MOTOBOY_SEM_VINCULO);

        await executeQuery("UPDATE motorista SET chave_pix = ? WHERE id_motorista = ?", [chave, mot.id_motorista]);

        return res.status(200).json({ ok: true, chave_pix: chave, message: "Chave Pix salva com sucesso!" });
    } catch (e) {
        console.error("PATCH /motoboy/chave-pix:", e.message);
        return res.status(500).json({ error: "Erro ao salvar a chave Pix." });
    }
});

// ---------- Localização informada pelo motoboy ou pelo link público ----------
// Texto do pedido que já existia (ignora "Retirada", "Localização marcada no mapa" etc.)
function locEnderecoAnterior(texto) {
    const t = String(texto || '').trim();
    return endInterpretarTexto(/^(retirada|mesa|balc[aã]o|localiza[cç][aã]o marcada|\(?endere[cç]o a confirmar)/i.test(t) ? '' : t);
}

// Junta o que foi informado agora, o endereço anterior do pedido e o mapa.
// preferirMapa: sem rua informada, usa a rua do GPS (link público) em vez da anterior (motoboy).
async function locMontarDados({ idEstab, enderecoAnterior, body, coords, preferirMapa }) {
    const ant = locEnderecoAnterior(enderecoAnterior);
    const inf = endInterpretarTexto(endLimpar(body.rua || body.endereco, 255));

    let geo = {};
    if (!inf.endereco && (preferirMapa || !ant.endereco)) {
        geo = (await solResolverEnderecoPorCoords(idEstab, coords.lat, coords.lng)) || {};
    }
    // O fallback por zona só traz um nome: não passa por cima de uma rua já conhecida
    const soZona = !geo.cidade && !geo.bairro && !geo.numero;
    const ruaNova = inf.endereco || (soZona && ant.endereco ? '' : geo.endereco || '');

    // Rua diferente: número, bairro e referência antigos não valem mais
    const trocouRua = ruaNova && ant.endereco && normalizarTexto(ruaNova) !== normalizarTexto(ant.endereco);
    const base = trocouRua ? {} : ant;

    // SELECT *: usa cidade/uf da loja se essas colunas existirem
    const loja = (await executeQuery('SELECT * FROM estabelecimento WHERE id_estabelecimento = ? LIMIT 1', [idEstab]))[0] || {};

    return {
        endereco: ruaNova || base.endereco || '',
        numero: endLimpar(body.numero, 20) || inf.numero || base.numero || geo.numero || '',
        bairro: inf.bairro || base.bairro || geo.bairro || '',
        cidade: inf.cidade || geo.cidade || ant.cidade || loja.cidade || '',
        uf: inf.uf || geo.uf || ant.uf || loja.uf || '',
        referencia: endLimpar(body.referencia, 255) || inf.referencia || base.referencia || ''
    };
}

// Grava o pino e o endereço confirmados pelo motoboy no pedido e na cliente_endereco
async function motoboySalvarLocalizacao(idPedido, idEstab, body) {
    const c = coordsValidas(body.latitude, body.longitude);
    if (!c) return false;

    const ped = (await executeQuery(
        `SELECT p.fone_cliente, p.endereco_entrega, p.id_estabelecimento, e.latitude, e.longitude
           FROM pedido p
           INNER JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
          WHERE p.id_pedido = ? AND p.id_estabelecimento = ? LIMIT 1`,
        [idPedido, idEstab]))[0];
    if (!ped) return false;

    // Mesma trava do link público: GPS longe demais da loja é erro de leitura
    const loja = coordsValidas(ped.latitude, ped.longitude);
    if (loja && haversineMetros(loja.lat, loja.lng, c.lat, c.lng) / 1000 > GEO_MAX_KM) return false;

    const dados = await locMontarDados({ idEstab, enderecoAnterior: ped.endereco_entrega, body, coords: c });
    const limpo = endDados(dados);
    const texto = limpo.endereco_texto ? solEnderecoTexto(limpo).slice(0, 255) : ped.endereco_entrega;

    await executeQuery(
        'UPDATE pedido SET rota = ?, endereco_entrega = ? WHERE id_pedido = ? AND id_estabelecimento = ?',
        [`https://www.google.com/maps?q=${c.lat},${c.lng}`, texto, idPedido, idEstab]);

    // salvarEnderecoCliente ignora telefone inválido, deduplica em 100 m e não apaga dados
    await salvarEnderecoCliente({
        idEstabelecimento: idEstab, telefone: ped.fone_cliente,
        latitude: c.lat, longitude: c.lng, dados, origem: 'MOTOBOY'
    });
    return true;
}

// ---------------------------------------------------------------------------
// PATCH /motoboy/entregas/:id_pedido/finalizar
// O motoboy dá baixa na própria entrega. Confere se o pedido é dele e reaproveita
// atualizarStatusPedido (estoque, ledger de repasse e WhatsApp, igual ao balcão).
// "Não é seu" responde 404: o front desloga o usuário em 401/403.
// ---------------------------------------------------------------------------
app.patch("/motoboy/entregas/:id_pedido/finalizar", token.ValidateJWT, async (req, res) => {
    try {
        const idPedido = Number(req.params.id_pedido);
        if (!Number.isInteger(idPedido) || idPedido <= 0) {
            return res.status(400).json({ error: "Pedido inválido." });
        }

        const mot = await getMotoristaDoToken(req);
        if (!mot) return res.status(404).json(MOTOBOY_SEM_VINCULO);

        const rows = await executeQuery(
            `SELECT status FROM pedido
              WHERE id_pedido = ? AND id_motorista = ? AND id_estabelecimento = ? LIMIT 1`,
            [idPedido, mot.id_motorista, mot.id_estabelecimento]
        );
        if (!rows.length) {
            return res.status(404).json({ error: "Pedido não encontrado nas suas entregas." });
        }

        const atual = String(rows[0].status || "").toUpperCase();
        if (atual === "C") {
            return res.status(409).json({ error: "Este pedido foi cancelado." });
        }
        if (atual === "W" || atual === "AGUARDANDO") {
            return res.status(409).json({ error: "Pedido aguardando pagamento. Fale com o balcão." });
        }

        req.params.id_pedido = idPedido;
        req.id_estabelecimento = mot.id_estabelecimento;
        // Salvar o local é opcional: falha aqui nunca impede a baixa da entrega
        const body = req.body || {};
        if (body.salvar_localizacao === true && atual !== "F") {
            let salvou = false;
            try {
                salvou = await motoboySalvarLocalizacao(idPedido, mot.id_estabelecimento, body);
            } catch (e) {
                console.error(`[Motoboy] Falha ao salvar localização do pedido ${idPedido}:`, e.message);
            }
            const responder = res.json.bind(res);
            res.json = (dados) => responder({ ...dados, localizacao_salva: salvou });
        }

        req.body = { status: "F" };
        return atualizarStatusPedido(req, res);
    } catch (e) {
        console.error("PATCH /motoboy/entregas/finalizar:", e.message);
        return res.status(500).json({ error: "Erro ao finalizar a entrega." });
    }
});

// ---------------------------------------------------------------------------
// GET /motoboy/meus-repasses  (últimos 30)
// Só seleciona colunas que existem em motoboy_repasse (algumas são opcionais).
// ---------------------------------------------------------------------------
app.get("/motoboy/meus-repasses", token.ValidateJWT, async (req, res) => {
    try {
        const mot = await getMotoristaDoToken(req);
        if (!mot) return res.status(404).json(MOTOBOY_SEM_VINCULO);

        const cols = await obterColunas("motoboy_repasse");
        const sel = ["id_repasse"];
        if (cols.has("data_turno")) sel.push("DATE_FORMAT(data_turno, '%Y-%m-%d') AS data_turno");
        if (cols.has("qtd_entregas")) sel.push("qtd_entregas");
        else if (cols.has("qtd_pedidos")) sel.push("qtd_pedidos AS qtd_entregas");
        ["valor_bruto", "valor_desconto", "valor_liquido", "chave_pix", "status", "erro_mensagem"]
            .forEach((c) => { if (cols.has(c)) sel.push(c); });
        if (cols.has("criado_em")) sel.push("criado_em");
        if (cols.has("pago_em")) sel.push("pago_em");

        const rows = await executeQuery(
            `SELECT ${sel.join(", ")} FROM motoboy_repasse WHERE id_motorista = ? ORDER BY id_repasse DESC LIMIT 30`,
            [mot.id_motorista]
        );

        return res.status(200).json(rows.map((r) => ({
            ...r,
            qtd_entregas: Number(r.qtd_entregas || 0),
            valor_bruto: Number(r.valor_bruto || 0),
            valor_desconto: Number(r.valor_desconto || 0),
            valor_liquido: Number(r.valor_liquido || 0)
        })));
    } catch (e) {
        console.error("GET /motoboy/meus-repasses:", e.message);
        return res.status(500).json({ error: "Erro ao listar os repasses." });
    }
});

// ===================================================================================
// ROTAS DO MAPA DO MOTOBOY (OSRM)
// Devolve até 3 opções de ordem de visita para as entregas em andamento:
//   rapida  -> menor tempo total (OSRM /trip)
//   pedidos -> quem pediu primeiro é entregue primeiro
//   perto   -> sempre vai ao destino mais próximo (vizinho mais próximo)
// Opções com a mesma ordem de outra já listada são descartadas.
// Campos antigos (geometry, distancia_km, duracao_min) = primeira opção ("pedidos").
// OSRM_BASE_URL (opcional) permite apontar para um OSRM próprio em vez do servidor público.
// ===================================================================================
const OSRM_BASE = process.env.OSRM_BASE_URL || "https://router.project-osrm.org";
const rotaMapaCache = new Map();               // chave -> { ts, payload }
const ROTA_MAPA_TTL_MS = 60 * 1000;            // a tela atualiza a cada 30 s; evita martelar o OSRM público

const ROTA_OPCOES = [
  { id: "rapida",  titulo: "Mais rápida",       descricao: "Menor tempo total de viagem" },
  { id: "pedidos", titulo: "Ordem dos pedidos", descricao: "Quem pediu primeiro é entregue primeiro" },
  { id: "perto",   titulo: "Mais perto primeiro", descricao: "Sempre segue para o destino mais próximo" },
];

async function osrmRota(pontos) {
  const coords = pontos.map((p) => `${p.lng},${p.lat}`).join(";");
  const { data } = await axios.get(`${OSRM_BASE}/route/v1/driving/${coords}`, {
    params: { overview: "full", geometries: "geojson" },
    timeout: 12000,
  });
  if (!data.routes || data.routes.length === 0) return null;
  const r = data.routes[0];
  return { geometry: r.geometry, distance: r.distance, duration: r.duration, legs: r.legs || [] };
}

// Ordem de menor tempo: ponto 0 (loja) fixo no início, fim livre. Retorna índices de `pins`.
async function osrmOrdemRapida(loja, pins) {
  if (pins.length < 2) return pins.map((_, i) => i);
  const coords = [loja, ...pins].map((p) => `${p.lng},${p.lat}`).join(";");
  const { data } = await axios.get(`${OSRM_BASE}/trip/v1/driving/${coords}`, {
    params: { source: "first", roundtrip: "false", overview: "false" },
    timeout: 12000,
  });
  if (data.code !== "Ok" || !Array.isArray(data.waypoints) || data.waypoints.length !== pins.length + 1) return null;
  return pins
    .map((_, i) => ({ i, pos: data.waypoints[i + 1].waypoint_index }))
    .sort((a, b) => a.pos - b.pos)
    .map((x) => x.i);
}

// Matriz de duração (segundos) entre [loja, ...pins]; cai para distância em linha reta se o OSRM falhar.
async function matrizDuracao(loja, pins) {
  const pontos = [loja, ...pins];
  try {
    const coords = pontos.map((p) => `${p.lng},${p.lat}`).join(";");
    const { data } = await axios.get(`${OSRM_BASE}/table/v1/driving/${coords}`, {
      params: { annotations: "duration" },
      timeout: 12000,
    });
    if (data.code === "Ok" && Array.isArray(data.durations)) return data.durations;
  } catch (e) {
    console.warn("[rota-mapa] OSRM /table falhou, usando linha reta:", e.message);
  }
  return pontos.map((a) => pontos.map((b) => haversineMetros(a.lat, a.lng, b.lat, b.lng)));
}

// Vizinho mais próximo a partir da loja (índice 0 da matriz). Retorna índices de `pins`.
function ordemMaisPerto(matriz) {
  const n = matriz.length;
  const visitado = new Set([0]);
  const ordem = [];
  let atual = 0;
  while (ordem.length < n - 1) {
    let melhor = -1;
    let menor = Infinity;
    for (let j = 1; j < n; j++) {
      if (visitado.has(j)) continue;
      const d = matriz[atual][j];
      if (d != null && d < menor) { menor = d; melhor = j; }
    }
    if (melhor === -1) {
      for (let j = 1; j < n; j++) if (!visitado.has(j)) { melhor = j; break; }
    }
    visitado.add(melhor);
    ordem.push(melhor - 1);
    atual = melhor;
  }
  return ordem;
}

app.get("/motoboy/rota-mapa", token.ValidateJWT, async (req, res) => {
  try {
    const mot = await getMotoristaDoToken(req);
    if (!mot) return res.status(404).json(MOTOBOY_SEM_VINCULO);

    const estabRows = await executeQuery(
      `SELECT nome, latitude, longitude FROM estabelecimento WHERE id_estabelecimento = ?`,
      [mot.id_estabelecimento]
    );
    const estab = estabRows[0];
    if (!estab || !estab.latitude || !estab.longitude) {
      return res.status(400).json({ error: "Coordenadas do estabelecimento não configuradas." });
    }
    const loja = { lat: Number(estab.latitude), lng: Number(estab.longitude) };
    const estabelecimento = { nome: estab.nome, latitude: loja.lat, longitude: loja.lng };

    const entregas = await executeQuery(
      `SELECT id_pedido, nome_cliente, fone_cliente, endereco_entrega, rota, status
         FROM pedido
        WHERE id_motorista = ?
          AND id_estabelecimento = ?
          AND COALESCE(status, '') NOT IN ('F', 'C', 'W')
        ORDER BY dt_pedido ASC, id_pedido ASC`,
      [mot.id_motorista, mot.id_estabelecimento]
    );

    const pins = [];
    const semLocalizacao = [];
    const localizacoes = await resolverLocalizacoes(entregas, estab, mot.id_estabelecimento);
    for (const e of entregas) {
      const loc = localizacoes.get(e.id_pedido);
      if (loc && Number.isFinite(loc.lat) && Number.isFinite(loc.lng)) {
        pins.push({
          id_pedido: e.id_pedido,
          nome_cliente: e.nome_cliente,
          endereco: e.endereco_entrega,
          status: e.status,
          latitude: loc.lat,
          longitude: loc.lng,
          origem: loc.tipo,
        });
      } else {
        semLocalizacao.push({
          id_pedido: e.id_pedido,
          endereco: e.endereco_entrega,
          aviso: (loc && loc.aviso) || null,
        });
      }
    }

    if (pins.length === 0) {
      return res.status(200).json({
        estabelecimento,
        pins: [],
        sem_localizacao: semLocalizacao,
        rotas: [],
        geometry: { type: "LineString", coordinates: [] },
        distancia_km: 0,
        duracao_min: 0,
      });
    }

    // cache curto por conjunto de pontos
    const chaveCache = JSON.stringify([loja, pins.map((p) => [p.id_pedido, p.latitude, p.longitude])]);
    const emCache = rotaMapaCache.get(chaveCache);
    if (emCache && Date.now() - emCache.ts < ROTA_MAPA_TTL_MS) {
      return res.status(200).json({ ...emCache.payload, sem_localizacao: semLocalizacao });
    }

    const pontosPins = pins.map((p) => ({ lat: p.latitude, lng: p.longitude }));

    // 1) ordens candidatas (índices de pins)
    const candidatas = [];
    let ordemRapida = null;
    try { ordemRapida = await osrmOrdemRapida(loja, pontosPins); }
    catch (e) { console.warn("[rota-mapa] OSRM /trip falhou:", e.message); }
    const matriz = pins.length > 1 ? await matrizDuracao(loja, pontosPins) : null;
    const ordemPerto = matriz ? ordemMaisPerto(matriz) : pins.map((_, i) => i);

    // "Ordem dos pedidos" vem primeiro: é o padrão e não pode ser descartada como repetida
    candidatas.push({ opcao: ROTA_OPCOES[1], ordem: pins.map((_, i) => i) });
    candidatas.push({ opcao: ROTA_OPCOES[0], ordem: ordemRapida || ordemPerto });
    candidatas.push({ opcao: ROTA_OPCOES[2], ordem: ordemPerto });

    // 2) descarta ordens repetidas
    const vistas = new Set();
    const distintas = candidatas.filter((c) => {
      const assinatura = c.ordem.join(",");
      if (vistas.has(assinatura)) return false;
      vistas.add(assinatura);
      return true;
    });

    // 3) traça cada uma no OSRM (em série, para não estourar o limite do servidor público)
    const rotas = [];
    for (const c of distintas) {
      try {
        const sequencia = c.ordem.map((i) => pins[i]);
        const r = await osrmRota([loja, ...sequencia.map((p) => ({ lat: p.latitude, lng: p.longitude }))]);
        if (!r) continue;
        let km = 0;
        let seg = 0;
        const paradas = sequencia.map((p, k) => {
          const leg = r.legs[k] || { distance: 0, duration: 0 };
          km += leg.distance;
          seg += leg.duration;
          return {
            id_pedido: p.id_pedido,
            ordem: k + 1,
            distancia_km_acum: Number((km / 1000).toFixed(2)),
            duracao_min_acum: Math.max(1, Math.round(seg / 60)),
          };
        });
        rotas.push({
          id: c.opcao.id,
          titulo: c.opcao.titulo,
          descricao: c.opcao.descricao,
          ordem: sequencia.map((p) => p.id_pedido),
          paradas,
          geometry: r.geometry,
          distancia_km: Number((r.distance / 1000).toFixed(2)),
          duracao_min: Number((r.duration / 60).toFixed(0)),
        });
      } catch (e) {
        console.warn(`[rota-mapa] falha ao traçar opção ${c.opcao.id}:`, e.message);
      }
    }

    if (rotas.length === 0) {
      return res.status(502).json({ error: "OSRM não retornou rota." });
    }

    const payload = {
      estabelecimento,
      pins,
      rotas,
      // compatibilidade com a tela antiga: = primeira opção
      geometry: rotas[0].geometry,
      distancia_km: rotas[0].distancia_km,
      duracao_min: rotas[0].duracao_min,
    };

    if (rotaMapaCache.size > 50) rotaMapaCache.clear();
    rotaMapaCache.set(chaveCache, { ts: Date.now(), payload });

    return res.status(200).json({ ...payload, sem_localizacao: semLocalizacao });
  } catch (err) {
    console.error("Erro /motoboy/rota-mapa:", err);
    return res.status(500).json({ error: "Erro ao calcular rota." });
  }
});



app.get("/motoboy/minhas-entregas", token.ValidateJWT, async (req, res) => {
  try {
    const mot = await getMotoristaDoToken(req);
    if (!mot) return res.status(404).json(MOTOBOY_SEM_VINCULO);

    const filtro = req.query.filtro === "historico" ? "historico" : "turno";
    const lojaRows = await executeQuery(
      `SELECT nome, latitude, longitude, fuso_horario_cidade, horario_abertura, horario_fechamento
         FROM estabelecimento WHERE id_estabelecimento = ? LIMIT 1`,
      [mot.id_estabelecimento]
    );
    const loja = lojaRows[0] || null;

    let sql = `
      SELECT p.id_pedido, p.nome_cliente, p.fone_cliente,
             p.endereco_entrega, p.rota,
             p.vl_entrega, p.vl_total, p.forma_pagamento, p.troco,
             p.status,
             DATE_FORMAT(p.dt_pedido, '%Y-%m-%d %H:%i:%s') AS dt_pedido
        FROM pedido p
       WHERE p.id_motorista = ?
         AND p.id_estabelecimento = ?
         AND COALESCE(p.status, '') NOT IN ('C', 'W')
    `;
    const params = [mot.id_motorista, mot.id_estabelecimento];

    if (filtro === "turno" && loja) {
      const semana = await carregarHorariosSemana(mot.id_estabelecimento, loja.horario_abertura, loja.horario_fechamento);
      const jan = janelaDoTurnoMotoboy(semana, loja.fuso_horario_cidade);
      sql += ` AND p.dt_pedido >= ? AND p.dt_pedido < ? `;
      params.push(mbParaMysql(jan.ini), mbParaMysql(jan.fim));
    }

    sql += ` ORDER BY (p.status NOT IN ('F','C')) DESC, p.dt_pedido DESC `;
    if (filtro === "historico") sql += " LIMIT 50 ";

    const entregas = await executeQuery(sql, params);
    // Ativos primeiro e, em cada grupo, por ordem de entrada. Ordena depois do SELECT para o
    // LIMIT do histórico continuar pegando os pedidos mais recentes.
    entregas.sort((a, b) =>
      Number(a.status === "F") - Number(b.status === "F") ||
      String(a.dt_pedido || "").localeCompare(String(b.dt_pedido || "")) ||
      a.id_pedido - b.id_pedido
    );
    const localizacoes = await resolverLocalizacoes(entregas, loja, mot.id_estabelecimento);

    return res.status(200).json({
      filtro,
      estabelecimento: loja ? { nome: loja.nome, latitude: loja.latitude, longitude: loja.longitude } : null,
      entregas: entregas.map((e) => ({
        ...e,
        localizacao: localizacoes.get(e.id_pedido) || null,
        vl_entrega: Number(e.vl_entrega || 0),
        vl_total: Number(e.vl_total || 0),
        troco: Number(e.troco || 0),
      })),
    });
  } catch (err) {
    console.error("Erro /motoboy/minhas-entregas:", err);
    return res.status(500).json({ error: "Erro ao buscar entregas." });
  }
});


app.get("/geocode/endereco-exato", async function (req, res) {
    try {
        const rua = String(req.query.rua || "").trim();
        const numero = String(req.query.numero || "").trim();
        const bairro = String(req.query.bairro || "").trim();
        const cidade = String(req.query.cidade || "").trim();
        const uf = String(req.query.uf || "").trim().toUpperCase();

        if (!rua || !cidade || uf.length < 2) {
            return res.status(400).json({ error: "Informe rua, cidade e UF para localizar o endereço." });
        }

        const numLimpo = numero && numero.toUpperCase() !== "S/N" ? numero : "";
        const consultas = [
            [numLimpo ? `${rua}, ${numLimpo}` : rua, bairro, cidade, uf, "Brasil"].filter(Boolean).join(", "),
            [rua, bairro, cidade, uf, "Brasil"].filter(Boolean).join(", "),
            [rua, cidade, uf, "Brasil"].filter(Boolean).join(", ")
        ];

        for (const q of consultas) {
            const r = await axios.get("https://nominatim.openstreetmap.org/search", {
                params: { format: "jsonv2", addressdetails: 1, countrycodes: "br", limit: 1, q },
                headers: { "User-Agent": "99Burger-Checkout/1.0" },
                timeout: 6000
            });
            if (Array.isArray(r.data) && r.data.length > 0) {
                const item = r.data[0];
                const addr = item.address || {};
                const cidadeAchada = normalizarTexto(addr.city || addr.town || addr.village || addr.municipality || "");
                const cidadePedida = normalizarTexto(cidade);
                if (cidadeAchada && !cidadeAchada.includes(cidadePedida) && !cidadePedida.includes(cidadeAchada)) {
                    continue;
                }
                return res.status(200).json({
                    lat: parseFloat(item.lat),
                    lng: parseFloat(item.lon),
                    display_name: item.display_name,
                    precisao: item.type || "street"
                });
            }
        }

        return res.status(404).json({
            error: "Não encontramos esse endereço no mapa. Confira o nome da rua e o número ou peça para a pessoa te mandar a localização."
        });
    } catch (e) {
        console.error("[geocode/endereco-exato] erro:", e.message);
        return res.status(502).json({ error: "Serviço de mapas indisponível no momento." });
    }
});

// 🕒 Coloca motoboys online como 'offline' 30 minutos após o encerramento do cardápio digital
async function desligarMotoboysAposFechamento() {
    try {
        const lojas = await executeQuery(
            `SELECT id_estabelecimento, horario_abertura, horario_fechamento, COALESCE(fuso_horario_cidade, -3) AS fuso
             FROM estabelecimento`
        );

        for (const loja of lojas) {
            const semana = await carregarHorariosSemana(
                loja.id_estabelecimento,
                loja.horario_abertura,
                loja.horario_fechamento
            );

            // Se não há nenhum horário configurado na semana, não desliga
            if (!semana.some(d => dadosTurno(d))) continue;

            const fusoHoras = Number(loja.fuso) || -3;
            const agoraLocal = new Date(Date.now() + fusoHoras * 3600000);
            const jan = janelaDoTurnoMotoboy(semana, fusoHoras);

            // janelaDoTurnoMotoboy retorna o último turno que já abriu;
            // se agora >= fim + 30 minutos (e a loja continua fechada), passa os motoboys para offline
            const avaliacao = avaliarHorarioAgora(semana, agoraNoFuso(fusoHoras));
            const passou30MinDoFim = agoraLocal.getTime() >= (jan.fim.getTime() + 30 * 60 * 1000);

            if (!avaliacao.aberto && passou30MinDoFim) {
                const resUpdate = await executeQuery(
                    `UPDATE motorista
                     SET status_trabalho = 'offline'
                     WHERE id_estabelecimento = ?
                       AND LOWER(COALESCE(status_trabalho, '')) = 'online'`,
                    [loja.id_estabelecimento]
                );
                if (resUpdate && resUpdate.affectedRows > 0) {
                    console.log(`[Motoboy Auto-Offline] Estabelecimento ${loja.id_estabelecimento}: ${resUpdate.affectedRows} motoboy(s) colocado(s) em offline.`);
                }
            }
        }
    } catch (e) {
        console.error("[Motoboy Auto-Offline] Erro:", e.message);
    }
}


// Executa 15s após subir o servidor e depois a cada 5 minutos
setTimeout(desligarMotoboysAposFechamento, 15000);
setInterval(desligarMotoboysAposFechamento, 5 * 60 * 1000);


// ===================================================================================
// WHATSAPP (Baileys) — robô do balcão/PDV
//   - Sessão do Baileys salva no MySQL (whatsapp_sessao): sobrevive a restart/deploy do Render
//   - Vários estabelecimentos ao mesmo tempo (uma conexão por id_estabelecimento)
//   - Saudação anti-spam, captura de pino GPS, contatos recentes para o PDV Delphi
//   - Resumo do pedido + Pix (copia e cola + QR) ao lançar pedido no PDV
//   - Avisos automáticos de status (P / E / F) + localização em 1 toque
//
// Variáveis de ambiente (todas opcionais):
//   WHATSAPP_EXIGIR_LOGIN=true   exige o JWT do lojista nas rotas /whatsapp/publico/:slug/* (recomendado)
//   WHATSAPP_LOG_LEVEL=info      nível de log interno do Baileys (padrão: silent)
// ===================================================================================
const QRCode = require('qrcode');
const pino = require('pino');

const waLogger = pino({ level: process.env.WHATSAPP_LOG_LEVEL || 'silent' });
const WA_SAUDACAO_HORAS = 6;
const WA_SAUDACAO_IDADE_MAX_SEG = 15 * 60;       // não saúda mensagem "velha" que chegou de uma só vez ao reconectar
const WA_URL_CARDAPIO = (slug) => `https://cardapio-cliente.vercel.app/cardapio_digital/${slug}`;
// ?k= assina o link: só quem recebeu no WhatsApp vê e altera o endereço (o número do pedido é sequencial)
function locAssinatura(idPedido) {
    if (!AVAL_SEGREDO) return '';
    return require('crypto').createHmac('sha256', AVAL_SEGREDO)
        .update(`localizacao:${Number(idPedido)}`).digest('hex').slice(0, 16);
}
const locAutorizado = (idPedido, k) => !!AVAL_SEGREDO && String(k || '') === locAssinatura(idPedido);
const WA_URL_LOCALIZACAO = (idPedido) =>
    `https://cardapio-cliente.vercel.app/localizacao/${idPedido}?k=${locAssinatura(idPedido)}`;

const waSessoes = new Map();                     // `${id_estabelecimento}_${slot}` -> sessão em memória
let waBaileysPromise = null;
let waVersaoCache = null;                        // { version, ate }
let waEncerrandoServidor = false;
let waSlotsProntos = false;                      // true quando o banco já aceita 2 aparelhos por loja (índice único com slot)

// ---- MULTI-SLOT: cada loja pode ter 2 aparelhos (slot 1 = principal, slot 2 = secundário) ----
const WA_SLOT_PADRAO = 1;
function waNormalizarSlot(v) { return Number(v) === 2 ? 2 : WA_SLOT_PADRAO; }
function waChaveSessao(idEstab, slot) { return `${Number(idEstab)}_${waNormalizarSlot(slot)}`; }
// Lê ?slot= (ou body.slot). Ausente = 1. Devolve null se vier algo diferente de 1 ou 2.
function waLerSlot(req) {
    const bruto = (req.query && req.query.slot !== undefined) ? req.query.slot : (req.body && req.body.slot);
    if (bruto === undefined || bruto === null || bruto === '') return WA_SLOT_PADRAO;
    const n = Number(bruto);
    return n === 1 || n === 2 ? n : null;
}

function waEsperar(ms) { return new Promise((r) => setTimeout(r, ms)); }
function waComTimeout(promise, ms, rotulo) {
    let t;
    const limite = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${rotulo || 'operação'}: tempo esgotado`)), ms); });
    return Promise.race([promise, limite]).finally(() => clearTimeout(t));
}

// Baileys 7 é ESM puro; o projeto é CommonJS -> import() dinâmico
function waCarregarBaileys() {
    if (!waBaileysPromise) waBaileysPromise = import('@whiskeysockets/baileys');
    return waBaileysPromise;
}

async function waVersaoWhatsApp(B) {
    if (waVersaoCache && waVersaoCache.ate > Date.now()) return waVersaoCache.version;
    try {
        const r = await waComTimeout(B.fetchLatestBaileysVersion(), 5000, 'fetchLatestBaileysVersion');
        if (r && Array.isArray(r.version)) {
            waVersaoCache = { version: r.version, ate: Date.now() + 6 * 60 * 60 * 1000 };
            return r.version;
        }
    } catch (e) { /* usa a versão embutida no Baileys */ }
    return undefined;
}

// ----------------------------------------------------------------------------------
// TABELAS (criadas sozinhas, se não existirem)
// ----------------------------------------------------------------------------------
// Migração idempotente: colunas novas + índice único (id_estabelecimento, slot, chave).
// Sem o índice novo, o slot 2 sobrescreveria as credenciais do slot 1 (ON DUPLICATE KEY).
async function waMigrarMultiSlot() {
    try {
        for (const sql of [
            'ALTER TABLE whatsapp_sessao ADD COLUMN slot TINYINT NOT NULL DEFAULT 1 AFTER id_estabelecimento',
            'ALTER TABLE whatsapp_contato_recente ADD COLUMN ultimo_slot TINYINT NOT NULL DEFAULT 1',
            'ALTER TABLE pedido ADD COLUMN slot_whatsapp TINYINT NOT NULL DEFAULT 1'
        ]) {
            try { await executeQuery(sql); }
            catch (e) { if (e.code !== 'ER_DUP_FIELDNAME') throw e; }
        }
        const idx = await executeQuery(
            `SELECT COUNT(*) AS n FROM information_schema.STATISTICS
              WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_sessao'
                AND INDEX_NAME = 'uq_whatsapp_sessao' AND COLUMN_NAME = 'slot'`
        );
        if (!Number(idx && idx[0] && idx[0].n)) {
            await executeQuery(
                'ALTER TABLE whatsapp_sessao DROP INDEX uq_whatsapp_sessao, ADD UNIQUE KEY uq_whatsapp_sessao (id_estabelecimento, slot, chave)'
            );
            console.log('[WhatsApp] Índice uq_whatsapp_sessao atualizado para (id_estabelecimento, slot, chave).');
        }
        waSlotsProntos = true;
    } catch (e) {
        waSlotsProntos = false;
        console.error('[WhatsApp] Falha na migração multi-slot (slot 2 ficará bloqueado):', e.message);
    }
}

async function waCriarTabelas() {
    await executeQuery(`
        CREATE TABLE IF NOT EXISTS whatsapp_sessao (
            id INT AUTO_INCREMENT PRIMARY KEY,
            id_estabelecimento INT NOT NULL,
            slot TINYINT NOT NULL DEFAULT 1,
            chave VARCHAR(190) NOT NULL,
            valor LONGTEXT NOT NULL,
            atualizado_em TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            UNIQUE KEY uq_whatsapp_sessao (id_estabelecimento, slot, chave)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await executeQuery(`
        CREATE TABLE IF NOT EXISTS whatsapp_contato_recente (
            id INT AUTO_INCREMENT PRIMARY KEY,
            id_estabelecimento INT NOT NULL,
            telefone VARCHAR(25) NOT NULL,
            nome_whatsapp VARCHAR(120) NULL,
            ultima_mensagem_em DATETIME NULL,
            saudacao_enviada_em DATETIME NULL,
            ultimo_slot TINYINT NOT NULL DEFAULT 1,
            UNIQUE KEY uq_whatsapp_contato (id_estabelecimento, telefone),
            KEY idx_whatsapp_contato_recente (id_estabelecimento, ultima_mensagem_em)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    await waMigrarMultiSlot();
    for (const sql of [
        'ALTER TABLE whatsapp_contato_recente ADD COLUMN pausado_ate DATETIME NULL',
        'ALTER TABLE whatsapp_contato_recente ADD COLUMN reativacao_enviada_em DATETIME NULL'
    ]) {
        try { await executeQuery(sql); }
        catch (e) { if (e.code !== 'ER_DUP_FIELDNAME') console.error('[WhatsApp] Coluna de automação:', e.message); }
    }
}
const waTabelasProntas = waCriarTabelas().then(() => true).catch((e) => {
    console.error('[WhatsApp] Falha ao criar tabelas:', e.message);
    return false;
});

// ----------------------------------------------------------------------------------
// AUTH STATE DO BAILEYS NO MYSQL (substitui o useMultiFileAuthState)
// ----------------------------------------------------------------------------------
function waChaveDb(chave) {
    return chave.length > 190 ? 'h:' + crypto.createHash('sha1').update(chave).digest('hex') : chave;
}

async function waUsarAuthStateMySQL(idEstab, B, sessao) {
    const { BufferJSON, initAuthCreds, proto } = B;
    const serializar = (v) => JSON.stringify(v, BufferJSON.replacer);
    const desserializar = (s) => JSON.parse(s, BufferJSON.reviver);
    const slot = sessao.slot;

    const linha = await executeQuery(
        "SELECT valor FROM whatsapp_sessao WHERE id_estabelecimento = ? AND slot = ? AND chave = 'creds' LIMIT 1",
        [idEstab, slot]
    );
    const creds = linha.length ? desserializar(linha[0].valor) : initAuthCreds();

    // Gravações das credenciais em fila: nunca fora de ordem, nunca depois de a sessão ser encerrada
    let filaCreds = Promise.resolve();
    sessao.esperarGravacoes = () => filaCreds;
    const saveCreds = () => {
        filaCreds = filaCreds.then(async () => {
            if (sessao.encerrada) return;
            await executeQuery(
                "INSERT INTO whatsapp_sessao (id_estabelecimento, slot, chave, valor) VALUES (?, ?, 'creds', ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)",
                [idEstab, slot, serializar(creds)]
            );
        }).catch((e) => console.error(`[WhatsApp ${idEstab}/${slot}] Falha ao salvar credenciais:`, e.message));
        return filaCreds;
    };

    const keys = {
        get: async (type, ids) => {
            const saida = {};
            if (!ids || !ids.length) return saida;
            const mapa = new Map(ids.map((id) => [waChaveDb(`${type}-${id}`), id]));
            const rows = await executeQuery(
                'SELECT chave, valor FROM whatsapp_sessao WHERE id_estabelecimento = ? AND slot = ? AND chave IN (?)',
                [idEstab, slot, [...mapa.keys()]]
            );
            for (const r of rows) {
                const id = mapa.get(r.chave);
                let v = desserializar(r.valor);
                if (type === 'app-state-sync-key' && v) v = proto.Message.AppStateSyncKeyData.fromObject(v);
                saida[id] = v;
            }
            return saida;
        },
        set: async (data) => {
            if (sessao.encerrada) return;
            const gravar = [];
            const apagar = [];
            for (const type of Object.keys(data)) {
                for (const id of Object.keys(data[type])) {
                    const valor = data[type][id];
                    const chave = waChaveDb(`${type}-${id}`);
                    if (valor === null || valor === undefined) apagar.push(chave);
                    else gravar.push([idEstab, slot, chave, serializar(valor)]);
                }
            }
            if (gravar.length) {
                await executeQuery(
                    'INSERT INTO whatsapp_sessao (id_estabelecimento, slot, chave, valor) VALUES ? ON DUPLICATE KEY UPDATE valor = VALUES(valor)',
                    [gravar]
                );
            }
            if (apagar.length) {
                await executeQuery('DELETE FROM whatsapp_sessao WHERE id_estabelecimento = ? AND slot = ? AND chave IN (?)', [idEstab, slot, apagar]);
            }
        }
    };

    return { state: { creds, keys }, saveCreds };
}

// ----------------------------------------------------------------------------------
// TELEFONE / JID
// ----------------------------------------------------------------------------------
function waSoDigitos(v) { return String(v || '').replace(/\D/g, ''); }

// Devolve só dígitos com DDI 55 (aceita "(15) 99999-9999", "15999999999", "5515999999999"...)
function waNormalizarTelefone(v) {
    let d = waSoDigitos(v).replace(/^0+/, '');
    if (d.length === 10 || d.length === 11) d = '55' + d;
    return d;
}
function waTelefoneValido(d) { return /^\d{12,15}$/.test(String(d || '')); }

// Celulares antigos do Brasil podem estar cadastrados sem o 9 (ou o contrário)
function waVariantesBR(d) {
    const lista = [d];
    if (d.startsWith('55')) {
        if (d.length === 13 && d[4] === '9') lista.push(d.slice(0, 4) + d.slice(5));
        else if (d.length === 12 && /[6-9]/.test(d[4])) lista.push(d.slice(0, 4) + '9' + d.slice(4));
    }
    return lista;
}

// Pedido gravado sem DDD (8 ou 9 dígitos) conta se o final do número bater com o do cliente
function waMesmoFone(fonePedido, fones) {
    const d = waNormalizarTelefone(fonePedido);
    if (d.length === 8 || d.length === 9) return fones.some(f => f.endsWith(d));
    return fones.includes(d);
}

// null = número sem WhatsApp / inválido
async function waResolverJid(sock, telefone) {
    const d = waNormalizarTelefone(telefone);
    if (!waTelefoneValido(d)) return null;
    try {
        const r = await waComTimeout(sock.onWhatsApp(...waVariantesBR(d)), 10000, 'onWhatsApp');
        const ok = (r || []).find((x) => x && x.exists);
        if (ok) return ok.jid;
        if (r && r.length) return null;
    } catch (e) {
        console.warn('[WhatsApp] onWhatsApp falhou, usando o número como veio:', e.message);
    }
    return `${d}@s.whatsapp.net`;
}

// Com slot: só aquele aparelho. Sem slot: qualquer aparelho conectado da loja (slot 1 primeiro).
function waSessaoConectada(idEstab, slot) {
    const ver = (n) => {
        const s = waSessoes.get(waChaveSessao(idEstab, n));
        return s && s.status === 'CONECTADO' && s.sock ? s : null;
    };
    if (slot !== undefined && slot !== null) return ver(waNormalizarSlot(slot));
    return ver(1) || ver(2);
}

// Aparelho em que o cliente falou por último (whatsapp_contato_recente.ultimo_slot);
// sem contato registrado, usa o slot salvo no pedido; sem nada, slot 1.
async function waSlotPreferido(idEstab, telefone, slotPedido) {
    try {
        const fones = waVariantesBR(waNormalizarTelefone(telefone)).map((f) => f.slice(0, 25));
        if (fones.length && waTelefoneValido(fones[0])) {
            const r = await executeQuery(
                `SELECT ultimo_slot FROM whatsapp_contato_recente
                  WHERE id_estabelecimento = ? AND telefone IN (?)
                  ORDER BY ultima_mensagem_em DESC LIMIT 1`,
                [idEstab, fones]
            );
            if (r.length && r[0].ultimo_slot) return waNormalizarSlot(r[0].ultimo_slot);
        }
    } catch (e) {
        console.warn(`[WhatsApp ${idEstab}] Não consegui ler o último slot do contato:`, e.message);
    }
    return slotPedido ? waNormalizarSlot(slotPedido) : WA_SLOT_PADRAO;
}

// Sessão para ENVIAR: a preferida; se estiver offline, cai para o outro aparelho conectado.
async function waSessaoParaEnvio(idEstab, telefone, slot) {
    const preferido = (slot === undefined || slot === null)
        ? await waSlotPreferido(idEstab, telefone)
        : waNormalizarSlot(slot);
    const s = waSessaoConectada(idEstab, preferido);
    if (s) return s;
    const outro = waSessaoConectada(idEstab, preferido === 1 ? 2 : 1);
    if (outro) console.warn(`[WhatsApp ${idEstab}] Slot ${preferido} offline: enviando pelo slot ${outro.slot}.`);
    return outro;
}

// slot opcional: sem ele, usa o último aparelho em que o cliente falou
async function waEnviarTexto(idEstab, telefone, texto, slot) {
    const s = await waSessaoParaEnvio(idEstab, telefone, slot);
    if (!s) return false;
    try {
        const jid = await waResolverJid(s.sock, telefone);
        if (!jid) { console.warn(`[WhatsApp ${idEstab}/${s.slot}] Número ${telefone} sem WhatsApp.`); return false; }
        await s.sock.sendMessage(jid, { text: texto });
        return true;
    } catch (e) {
        console.error(`[WhatsApp ${idEstab}/${s.slot}] Falha ao enviar texto:`, e.message);
        return false;
    }
}

async function waEnviarImagem(idEstab, telefone, buffer, legenda, slot) {
    const s = await waSessaoParaEnvio(idEstab, telefone, slot);
    if (!s) return false;
    try {
        const jid = await waResolverJid(s.sock, telefone);
        if (!jid) return false;
        await s.sock.sendMessage(jid, { image: buffer, caption: legenda || undefined });
        return true;
    } catch (e) {
        console.error(`[WhatsApp ${idEstab}/${s.slot}] Falha ao enviar imagem:`, e.message);
        return false;
    }
}

// ----------------------------------------------------------------------------------
// CICLO DE VIDA DA SESSÃO
// ----------------------------------------------------------------------------------
async function waConectar(sessao) {
    const B = await waCarregarBaileys();
    const makeWASocket = B.default || B.makeWASocket;
    const { state, saveCreds } = await waUsarAuthStateMySQL(sessao.id, B, sessao);
    if (sessao.encerrada) return;

    const version = await waVersaoWhatsApp(B);
    const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: { creds: state.creds, keys: B.makeCacheableSignalKeyStore(state.keys, waLogger) },
        logger: waLogger,
        browser: ['99Burger', 'Chrome', '1.0.0'],
        markOnlineOnConnect: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        generateHighQualityLinkPreview: false,
        getMessage: async () => undefined
    });

    sessao.sock = sock;
    sessao.state = state;

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', (u) => {
        waAoMudarConexao(sessao, sock, B, u).catch((e) => console.error(`[WhatsApp ${sessao.id}/${sessao.slot}] connection.update:`, e.message));
    });
    waMarcarEnviosDoRobo(sock, B);
    sock.ev.on('messages.upsert', (ev) => {
        waAoReceberMensagens(sessao, sock, B, ev).catch((e) => console.error(`[WhatsApp ${sessao.id}/${sessao.slot}] messages.upsert:`, e.message));
    });
}

function waAgendarReconexao(sessao, atrasoMs) {
    if (sessao.encerrada || waEncerrandoServidor) return;
    if (sessao.timer) clearTimeout(sessao.timer);
    sessao.status = 'CONECTANDO';
    sessao.timer = setTimeout(() => {
        sessao.timer = null;
        if (sessao.encerrada || waEncerrandoServidor) return;
        waConectar(sessao).catch((e) => {
            console.error(`[WhatsApp ${sessao.id}/${sessao.slot}] Falha ao reconectar:`, e.message);
            sessao.tentativas += 1;
            waAgendarReconexao(sessao, Math.min(60000, 2000 * 2 ** Math.min(sessao.tentativas, 5)));
        });
    }, atrasoMs);
}

async function waAoMudarConexao(sessao, sock, B, update) {
    if (sessao.sock !== sock || sessao.encerrada) return;
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
        try {
            sessao.qr = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
            sessao.status = 'AGUARDANDO_QR';
        } catch (e) {
            console.error(`[WhatsApp ${sessao.id}/${sessao.slot}] Falha ao gerar imagem do QR:`, e.message);
        }
    }

    if (connection === 'open') {
        sessao.status = 'CONECTADO';
        sessao.qr = null;
        sessao.tentativas = 0;
        try { sessao.telefone = waSoDigitos(B.jidDecode(sock.user && sock.user.id)?.user) || null; } catch (e) { sessao.telefone = null; }
        console.log(`✅ [WhatsApp ${sessao.id}/${sessao.slot}] Conectado (${sessao.telefone || 'número desconhecido'}).`);
        return;
    }

    if (connection === 'close') {
        const codigo = lastDisconnect?.error?.output?.statusCode;
        const DR = B.DisconnectReason;
        sessao.qr = null;

        // Desconectou pelo celular ("Aparelhos conectados"): credenciais não valem mais
        if (codigo === DR.loggedOut) {
            console.warn(`[WhatsApp ${sessao.id}/${sessao.slot}] Sessão encerrada pelo celular. Limpando credenciais.`);
            await waEncerrarSessao(sessao.id, { logout: false, limpar: true, slot: sessao.slot });
            return;
        }
        // Outra instância (ex.: deploy do Render sobrepondo a antiga) assumiu a sessão: NÃO briga por ela
        if (codigo === DR.connectionReplaced) {
            console.warn(`[WhatsApp ${sessao.id}/${sessao.slot}] Sessão assumida por outra instância. Esta instância não reconecta.`);
            await waEncerrarSessao(sessao.id, { logout: false, limpar: false, slot: sessao.slot });
            return;
        }

        const pareado = !!(sessao.state && sessao.state.creds && sessao.state.creds.me);
        const reinicioAposPareamento = codigo === DR.restartRequired;
        // Ainda não pareou (QR expirou/ninguém leu): para; a próxima consulta de status gera outro QR
        if (!pareado && !reinicioAposPareamento) {
            console.log(`[WhatsApp ${sessao.id}/${sessao.slot}] QR Code expirou sem pareamento.`);
            await waEncerrarSessao(sessao.id, { logout: false, limpar: false, slot: sessao.slot });
            return;
        }

        sessao.tentativas += 1;
        if (codigo === DR.badSession && sessao.tentativas > 8) {
            console.error(`[WhatsApp ${sessao.id}/${sessao.slot}] Sessão corrompida após várias tentativas. Parando (gere um novo QR).`);
            await waEncerrarSessao(sessao.id, { logout: false, limpar: false, slot: sessao.slot });
            return;
        }
        const atraso = reinicioAposPareamento ? 500 : Math.min(60000, 2000 * 2 ** Math.min(sessao.tentativas, 5));
        console.warn(`[WhatsApp ${sessao.id}/${sessao.slot}] Conexão fechada (código ${codigo || '?'}). Reconectando em ${Math.round(atraso / 1000)}s...`);
        waAgendarReconexao(sessao, atraso);
    }
}

async function waIniciarSessao(idEstab, slot) {
    idEstab = Number(idEstab);
    slot = waNormalizarSlot(slot);
    const chave = waChaveSessao(idEstab, slot);
    const existente = waSessoes.get(chave);
    if (existente) return existente;

    // Registra ANTES de qualquer await: duas chamadas simultâneas nunca abrem dois sockets
    const sessao = {
        id: idEstab, slot, chave, sock: null, state: null, status: 'CONECTANDO', qr: null, telefone: null,
        tentativas: 0, encerrada: false, timer: null, recemIniciada: true, esperarGravacoes: () => Promise.resolve()
    };
    waSessoes.set(chave, sessao);

    try {
        await waTabelasProntas;
        // Segurança: sem o índice (id_estabelecimento, slot, chave) o slot 2 corromperia as credenciais do slot 1
        if (slot !== 1 && !waSlotsProntos) throw new Error('banco ainda não preparado para o 2º aparelho (migração multi-slot falhou)');
        await waConectar(sessao);
    } catch (e) {
        console.error(`[WhatsApp ${idEstab}/${slot}] Falha ao iniciar:`, e.message);
        if (waSessoes.get(chave) === sessao) waSessoes.delete(chave);
        throw e;
    }
    return sessao;
}

async function waEncerrarSessao(idEstab, { logout = false, limpar = true, slot } = {}) {
    idEstab = Number(idEstab);
    slot = waNormalizarSlot(slot);
    const chave = waChaveSessao(idEstab, slot);
    const s = waSessoes.get(chave);
    if (s) {
        s.encerrada = true;
        if (s.timer) { clearTimeout(s.timer); s.timer = null; }
        if (s.sock) {
            if (logout) { try { await waComTimeout(s.sock.logout(), 6000, 'logout'); } catch (e) { /* já caiu */ } }
            try { s.sock.end(undefined); } catch (e) { /* ignora */ }
        }
        waSessoes.delete(chave);
        try { await s.esperarGravacoes(); } catch (e) { /* ignora */ }
    }
    if (limpar) {
        await executeQuery('DELETE FROM whatsapp_sessao WHERE id_estabelecimento = ? AND slot = ?', [idEstab, slot]);
    }
}

// Estado para a página do Cardápio Digital (um cartão por aparelho)
async function waObterStatus(idEstab, slot) {
    idEstab = Number(idEstab);
    slot = waNormalizarSlot(slot);
    const chave = waChaveSessao(idEstab, slot);
    let s = waSessoes.get(chave);
    let acabouDeIniciar = false;
    if (!s) {
        s = await waIniciarSessao(idEstab, slot);
        acabouDeIniciar = true;
    }

    // Recém iniciada: espera o Baileys devolver o primeiro QR (até ~10s) para a página já receber a imagem
    if (acabouDeIniciar) {
        for (let i = 0; i < 20 && waSessoes.get(chave) === s && s.status === 'CONECTANDO' && !s.qr; i++) {
            await waEsperar(500);
        }
    }

    if (s.status === 'CONECTADO') return { status: 'CONECTADO', slot, telefone: s.telefone };
    if (s.status === 'AGUARDANDO_QR' && s.qr) return { status: 'AGUARDANDO_QR', slot, qr_base64: s.qr };
    return { status: 'DESCONECTADO', slot, gerando_qr: waSessoes.get(chave) === s };
}

// Sobe sozinho as sessões que já estavam pareadas (deploy / restart do Render): todos os pares (loja, slot)
async function waIniciarSessoesSalvas() {
    try {
        await waTabelasProntas;
        const rows = await executeQuery(
            `SELECT DISTINCT id_estabelecimento, slot FROM whatsapp_sessao WHERE chave = 'creds' AND valor LIKE '%"me":{%'`
        );
        if (rows.length) console.log(`[WhatsApp] Restaurando ${rows.length} sessão(ões) salva(s) no banco...`);
        for (const r of rows) {
            waIniciarSessao(r.id_estabelecimento, r.slot).catch((e) => console.error(`[WhatsApp ${r.id_estabelecimento}/${r.slot}] Não restaurou:`, e.message));
            await waEsperar(1500);
        }
    } catch (e) {
        console.error('[WhatsApp] Erro ao restaurar sessões:', e.message);
    }
}
setTimeout(waIniciarSessoesSalvas, 4000);

// Render manda SIGTERM no deploy: fecha os sockets SEM deslogar e termina
process.on('SIGTERM', async () => {
    waEncerrandoServidor = true;
    try {
        const filas = [];
        for (const s of waSessoes.values()) {
            if (s.timer) clearTimeout(s.timer);
            filas.push(s.esperarGravacoes());
            try { if (s.sock) s.sock.end(undefined); } catch (e) { /* ignora */ }
        }
        await waComTimeout(Promise.all(filas), 4000, 'SIGTERM');
    } catch (e) { /* ignora */ }
    process.exit(0);
});

// ----------------------------------------------------------------------------------
// MENSAGENS RECEBIDAS
// ----------------------------------------------------------------------------------
function waTimestampSeg(ts) {
    if (ts && typeof ts === 'object' && typeof ts.toNumber === 'function') return ts.toNumber();
    return Number(ts) || 0;
}

async function waTelefoneDaMensagem(sock, key) {
    const jids = [key.remoteJid, key.remoteJidAlt].filter(Boolean);
    for (const j of jids) {
        if (j.endsWith('@s.whatsapp.net')) return waSoDigitos(j.split('@')[0].split(':')[0]);
    }
    const lid = jids.find((j) => j.endsWith('@lid'));
    if (lid) {
        try {
            const pn = await sock.signalRepository?.lidMapping?.getPNForLID(lid);
            if (pn) return waSoDigitos(String(pn).split('@')[0].split(':')[0]);
        } catch (e) { /* sem mapeamento */ }
    }
    return null;
}

async function waAoReceberMensagens(sessao, sock, B, { messages, type }) {
    if (sessao.sock !== sock || sessao.encerrada || type !== 'notify') return;
    for (const msg of messages || []) {
        try {
            await waTratarMensagem(sessao, sock, B, msg);
        } catch (e) {
            console.error(`[WhatsApp ${sessao.id}/${sessao.slot}] Erro ao tratar mensagem:`, e.message);
        }
    }
}

async function waTratarMensagem(sessao, sock, B, msg) {
    const key = msg.key || {};
    const jid = key.remoteJid || '';
    // Ignora: sem conteúdo, grupos, status, listas de transmissão e canais
    if (!msg.message) return;
    if (!jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter') || jid === 'status@broadcast') return;

    const conteudo = B.normalizeMessageContent(msg.message) || {};
    const tipo = Object.keys(conteudo).find((k) => k !== 'messageContextInfo' && k !== 'senderKeyDistributionMessage');
    if (!tipo || ['protocolMessage', 'reactionMessage', 'encReactionMessage', 'pollUpdateMessage', 'keepInChatMessage'].includes(tipo)) return;

    const telefone = await waTelefoneDaMensagem(sock, key);

    // Enviada pelo aparelho da loja: se não foi o robô, o atendente assumiu a conversa
    if (key.fromMe) {
        const idadeEnvio = Date.now() / 1000 - waTimestampSeg(msg.messageTimestamp);
        if (waIdsDoRobo.has(key.id) || idadeEnvio > WA_SAUDACAO_IDADE_MAX_SEG) return;
        if (telefone && waTelefoneValido(telefone) && telefone !== waSoDigitos(sessao.telefone)) {
            await waPausarContato(sessao.id, telefone, sessao.slot);
        }
        return;
    }

    if (!telefone || !waTelefoneValido(telefone)) {
        console.warn(`[WhatsApp ${sessao.id}/${sessao.slot}] Mensagem de ${jid} sem telefone identificável (LID sem mapeamento). Ignorada.`);
        return;
    }
    const nome = String(msg.pushName || '').trim().slice(0, 120);

    // 1) Contato recente (alimenta a lista de 1 clique do PDV)
    await executeQuery(
        `INSERT INTO whatsapp_contato_recente (id_estabelecimento, telefone, nome_whatsapp, ultima_mensagem_em, ultimo_slot)
         VALUES (?, ?, ?, NOW(), ?)
         ON DUPLICATE KEY UPDATE
            nome_whatsapp = COALESCE(NULLIF(VALUES(nome_whatsapp), ''), nome_whatsapp),
            ultima_mensagem_em = NOW(),
            ultimo_slot = VALUES(ultimo_slot)`,
        [sessao.id, telefone.slice(0, 25), nome || null, sessao.slot]
    );

    // Comprovante (imagem/PDF) de cliente com Pix pendente hoje: só sinaliza, não aprova
    const doc = conteudo.documentMessage;
    if (conteudo.imageMessage || /^(application\/pdf|image\/)/i.test(doc?.mimetype || '')) {
        try {
            const fones = waVariantesBR(waNormalizarTelefone(telefone));
            const pend = await executeQuery(
                `SELECT id_pedido, fone_cliente FROM pedido
                  WHERE id_estabelecimento = ? AND mp_status = 'pending' AND status <> 'C'
                    AND DATE(dt_pedido) = ? AND ${SQL_FONE8}
                  ORDER BY id_pedido DESC`,
                [sessao.id, waBrasiliaTexto().slice(0, 10), fones[0].slice(-8)]);
            const ped = pend.find(p => fones.includes(waNormalizarTelefone(p.fone_cliente)));
            if (ped) await executeQuery('UPDATE pedido SET comprovante_enviado = 1 WHERE id_pedido = ?', [ped.id_pedido]);
        } catch (e) {
            console.error('[Comprovante]', e.message);
        }
    }

    // 2) Localização nativa do WhatsApp -> pino do pedido ativo
    const loc = conteudo.locationMessage || conteudo.liveLocationMessage;
    if (loc && loc.degreesLatitude != null && loc.degreesLongitude != null) {
        const idPedido = await waSalvarPinoNoPedido(sessao.id, telefone, loc.degreesLatitude, loc.degreesLongitude);
        if (idPedido) {
            await sock.sendMessage(jid, { text: `Localização recebida e enviada ao motoboy ✅ (pedido #${idPedido})` });
            await waEnviarRastreioAposConfirmar(idPedido);
            return;
        }
    }

    // 3) Saudação automática (no máximo 1 a cada 6h por cliente)
    const idade = Date.now() / 1000 - waTimestampSeg(msg.messageTimestamp);
    if (idade > WA_SAUDACAO_IDADE_MAX_SEG) return;
    // 4) Resposta de avaliação (nota 1 a 5 / comentário)
    const texto = conteudo.conversation || conteudo.extendedTextMessage?.text;
    if (texto && await avalTratarWhatsApp(sessao.id, sock, jid, telefone, texto)) return;

    // 5) #robo / #cardapio encerra a pausa e manda o link na hora
    if (/(^|\s)#(robo|rob[oô]|cardapio|card[áa]pio)(?![\p{L}\d])/iu.test(String(texto || ''))) {
        await waRetomarContato(sessao.id, telefone);
    } else if (await waContatoPausado(sessao.id, telefone)) {
        return;
    }

    // 6) Saudação
    await waSaudarSeNecessario(sessao.id, sock, jid, telefone, nome, sessao.slot);
}

// ================== BRINDE (migração para o Cardápio Digital) ==================
// NOVO: enquanto tiver menos de 3 pedidos finalizados no Cardápio Digital (sem valor mínimo).
// FIDELIDADE: a partir do 3º, a cada 5 pedidos digitais, com o ticket médio do cliente como mínimo.
// O item é escolhido sozinho e é sempre batata. promo_brinde_item é OPCIONAL: ativo=0 bloqueia, padrao=1 prioriza (só entre batatas).
const BRINDE_MINUTOS = Number(process.env.PROMO_BRINDE_MINUTOS) || 25;
const BRINDE_A_CADA = 5;
const BRINDE_BOAS_VINDAS = 3;  // pedidos digitais com brinde sem mínimo
const BRINDE_HIST_MIN = 5;     // faixa do item favorito no brinde de boas-vindas

// Teto de preço do brinde conforme o ticket médio do cliente
const BRINDE_TETO_ENTRADA = 8.5;  // 1º pedido digital e ticket abaixo de R$ 50
const BRINDE_TETO_MEDIO = 12;     // ticket de R$ 50 a R$ 119,99
const BRINDE_TETO_ALTO = 18;      // ticket a partir de R$ 120 (libera refri 2L etc.)
const BRINDE_TICKET_MEDIO = 50;
const BRINDE_TICKET_ALTO = 120;
const brindeTeto = (ticket) => ticket >= BRINDE_TICKET_ALTO ? BRINDE_TETO_ALTO
    : ticket >= BRINDE_TICKET_MEDIO ? BRINDE_TETO_MEDIO : BRINDE_TETO_ENTRADA;

// O ÚNICO brinde permitido é batata (de preferência o adicional de batata). Refri, suco, catupiry,
// sobremesa etc. nunca saem de brinde, mesmo sendo favorito do cliente ou cadastrados em promo_brinde_item.
const BRINDE_SEGURO = /batata/i;
const BRINDE_ADICIONAL_BATATA = /adicional.*batata|batata.*adicional/i;
// Brinde nunca é pizza/combo nem bebida de litro (1L, 2L...), mesmo cadastrado à mão em promo_brinde_item
const brindeBloqueado = (nome, categoria) => PRODUTO_LITRO.test(nome || '')
    || PRODUTO_CARO_DEMAIS.test(`${nome || ''} ${categoria || ''}`);
const BRINDE_PROIBIDO = /cerveja|chopp|lat[aã]o|long ?neck|skol|brahma|itaipava|heineken|budweiser|amstel|whisk|vodka|vinho|pinga|cacha[çc]a|cop[aã]o|\bdose\b|\bgin\b|\brum\b|\bice\b|conhaque|campari|catuaba|corote|licor|tequila|destilad|alco[oó]l|cigarr|tabac|palheiro|isqueiro|narguil|ess[eê]ncia/i;

// Pedido feito pelo cardápio digital (o PDV via WhatsApp usa 'wa-')
const SQL_DIGITAL = `session_id IS NOT NULL AND session_id <> '' AND session_id NOT LIKE 'wa-%'`;
// Só entrega ou retirada (mesa/salão fica fora)
const SQL_SEM_MESA = `COALESCE(numero_mesa, 0) = 0 AND UPPER(COALESCE(local_consumo, '')) NOT REGEXP 'MESA|SALAO|SALÃO|^LOCAL'`;
const SQL_FONE8 = `RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(fone_cliente,' ',''),'-',''),'(',''),')',''), 8) = ?`;

const brindeTabela = (async () => {
    await executeQuery(`
        CREATE TABLE IF NOT EXISTS promo_brinde (
            id INT AUTO_INCREMENT PRIMARY KEY,
            id_estabelecimento INT NOT NULL,
            token VARCHAR(40) NOT NULL UNIQUE,
            telefone VARCHAR(25) NOT NULL,
            tipo VARCHAR(12) NOT NULL,
            id_produto INT NOT NULL,
            criado_em DATETIME NOT NULL,
            expira_em DATETIME NOT NULL,
            id_pedido INT NULL,
            usado_em DATETIME NULL,
            KEY idx_brinde_fone (id_estabelecimento, telefone)
        )`);
    await executeQuery(`
        CREATE TABLE IF NOT EXISTS promo_brinde_item (
            id_estabelecimento INT NOT NULL,
            id_produto INT NOT NULL,
            padrao TINYINT NOT NULL DEFAULT 0,
            ativo TINYINT NOT NULL DEFAULT 1,
            PRIMARY KEY (id_estabelecimento, id_produto)
        )`);
    // Colunas novas (ignora se já existirem)
    for (const sql of [
        'ALTER TABLE estabelecimento ADD COLUMN brinde_valor_minimo DECIMAL(10,2) NOT NULL DEFAULT 40',
        'ALTER TABLE promo_brinde ADD COLUMN valor_minimo DECIMAL(10,2) NOT NULL DEFAULT 0',
        'ALTER TABLE promo_brinde ADD COLUMN lembrete_enviado TINYINT NOT NULL DEFAULT 0',
        'ALTER TABLE promo_brinde ADD COLUMN id_slot TINYINT NULL'
    ]) {
        try { await executeQuery(sql); }
        catch (e) { if (e.code !== 'ER_DUP_FIELDNAME') throw e; }
    }
})().catch(e => console.error('[Brinde] Falha ao preparar tabelas:', e.message));

// Brinde "gasto": ligado a pedido não cancelado (Pix não pago libera depois de 1h)
const BRINDE_USADO = `b.id_pedido IS NOT NULL AND p.status <> 'C'
    AND NOT (p.status = 'W' AND b.usado_em < NOW() - INTERVAL 1 HOUR)`;

// Produtos que podem virar brinde, já na ordem de preferência para quem não tem favorito
async function brindeCandidatos(idEstab, teto) {
    const rows = await executeQuery(
        `SELECT pr.id_produto, pr.nome, pr.preco, c.descricao AS categoria, bi.ativo, bi.padrao,
                (SELECT COUNT(*) FROM pedido_item pi WHERE pi.id_produto = pr.id_produto) AS vendas
           FROM produto pr
           LEFT JOIN produto_categoria c ON c.id_categoria = pr.id_categoria
           LEFT JOIN promo_brinde_item bi
                  ON bi.id_estabelecimento = pr.id_estabelecimento AND bi.id_produto = pr.id_produto
          WHERE pr.id_estabelecimento = ? AND pr.preco > 0 AND pr.preco <= ?
            AND (pr.qtd IS NULL OR pr.qtd > 0)
            AND NOT EXISTS (SELECT 1 FROM produto_opcao o WHERE o.id_produto = pr.id_produto
                             AND o.ind_ativo = 'S' AND o.ind_obrigatorio = 'S')`,
        [idEstab, teto]);
    const adicional = (r) => (BRINDE_ADICIONAL_BATATA.test(r.nome) ? 1 : 0);
    return rows
        .filter(r => !BRINDE_PROIBIDO.test(`${r.nome} ${r.categoria || ''}`) && !brindeBloqueado(r.nome, r.categoria))
        // Só batata; ativo=0 em promo_brinde_item ainda bloqueia, mas ativo=1 não libera item que não seja batata
        .filter(r => BRINDE_SEGURO.test(r.nome) && (r.ativo === null || Number(r.ativo) === 1))
        // "Adicional de batata" sempre na frente; depois padrão marcado e, por fim, o mais barato
        .sort((x, y) => adicional(y) - adicional(x)
            || (Number(y.padrao) || 0) - (Number(x.padrao) || 0)
            || Number(x.preco) - Number(y.preco)
            || Number(y.vendas) - Number(x.vendas));
}

// Pedidos de entrega/retirada do telefone (confere DDD pelas variantes)
async function brindePedidos(idEstab, fones) {
    const r = await executeQuery(
        `SELECT id_pedido, status, vl_total, fone_cliente, (${SQL_DIGITAL}) AS digital,
                COALESCE(NULLIF(vl_subtotal, 0), vl_total - COALESCE(vl_entrega, 0)) AS subtotal
           FROM pedido
          WHERE id_estabelecimento = ? AND status <> 'C' AND ${SQL_SEM_MESA} AND ${SQL_FONE8}
          ORDER BY id_pedido DESC`,
        [idEstab, fones[0].slice(-8)]);
    return r.filter(p => waMesmoFone(p.fone_cliente, fones));
}

async function brindeHistorico(idEstab, fones) {
    return executeQuery(
        `SELECT b.token, b.tipo, b.id_produto, b.valor_minimo, b.id_pedido, (b.expira_em > NOW()) AS valido,
                p.status AS pedido_status, (${BRINDE_USADO}) AS usado
           FROM promo_brinde b LEFT JOIN pedido p ON p.id_pedido = b.id_pedido
          WHERE b.id_estabelecimento = ? AND b.telefone IN (?) ORDER BY b.id DESC`,
        [idEstab, fones]);
}

const brindeDigitaisFinalizados = (pedidos) => pedidos.filter(p => p.status === 'F' && Number(p.digital));

// Brinde já preso a um pedido que ainda não foi finalizado: não libera outro em cima
const brindeEmAndamento = (brindes) => brindes.some(b => Number(b.usado) && b.pedido_status !== 'F');

// Placar do ciclo atual: pedidos digitais finalizados desde o último brinde de fidelidade usado
function brindeCiclo(pedidos, brindes) {
    const finalizados = brindeDigitaisFinalizados(pedidos);
    const ultimo = brindes.filter(b => b.tipo === 'FIDELIDADE' && Number(b.usado))
        .sort((x, y) => y.id_pedido - x.id_pedido)[0];
    const contados = ultimo ? finalizados.filter(p => p.id_pedido > ultimo.id_pedido) : finalizados;
    const feitos = Math.min(contados.length, BRINDE_A_CADA);
    return {
        feitos,
        faltam: BRINDE_A_CADA - feitos,
        meta: BRINDE_A_CADA,
        fase: finalizados.length < BRINDE_BOAS_VINDAS ? 'boas_vindas' : 'fidelidade'
    };
}

// Quantos pedidos digitais faltam para a fidelidade (null = ainda na fase de boas-vindas)
function brindeFaltam(pedidos, brindes) {
    const ciclo = brindeCiclo(pedidos, brindes);
    return ciclo.fase === 'boas_vindas' ? null : ciclo.faltam;
}

// Boas-vindas: batata favorita entre R$ 5 e o teto; sem histórico, o adicional de batata
async function brindeBoasVindas(idEstab, pedidos, teto) {
    const finalizados = pedidos.filter(p => p.status === 'F');
    if (finalizados.length) {
        const favoritos = await executeQuery(
            `SELECT pr.id_produto, pr.nome, pr.preco, c.descricao AS categoria, bi.ativo,
                    COUNT(DISTINCT pi.id_pedido) AS n
               FROM pedido_item pi
               INNER JOIN produto pr ON pr.id_produto = pi.id_produto
               LEFT JOIN produto_categoria c ON c.id_categoria = pr.id_categoria
               LEFT JOIN promo_brinde_item bi
                      ON bi.id_estabelecimento = pr.id_estabelecimento AND bi.id_produto = pr.id_produto
              WHERE pi.id_pedido IN (?) AND pi.vl_unitario > 0 AND pr.id_estabelecimento = ?
                AND pr.preco BETWEEN ? AND ? AND (pr.qtd IS NULL OR pr.qtd > 0)
                AND COALESCE(bi.ativo, 1) = 1
                AND NOT EXISTS (SELECT 1 FROM produto_opcao o WHERE o.id_produto = pr.id_produto
                                 AND o.ind_ativo = 'S' AND o.ind_obrigatorio = 'S')
              GROUP BY pr.id_produto, pr.nome, pr.preco, c.descricao, bi.ativo
              ORDER BY n DESC, pr.preco ASC`,
            [finalizados.map(p => p.id_pedido), idEstab, BRINDE_HIST_MIN, teto]);
        // o favorito só vale se for batata (adicional de batata tem prioridade); outros itens são ignorados
        const favoritosOk = favoritos.filter(f => !BRINDE_PROIBIDO.test(`${f.nome} ${f.categoria || ''}`)
            && !brindeBloqueado(f.nome, f.categoria)
            && BRINDE_SEGURO.test(f.nome));
        const favorito = favoritosOk.find(f => BRINDE_ADICIONAL_BATATA.test(f.nome)) || favoritosOk[0];
        if (favorito) return { prod: favorito, minimo: 0 };
    }
    const candidatos = await brindeCandidatos(idEstab, teto);
    // candidatos já vem só com batata, com o adicional de batata na frente
    const padrao = candidatos[0];
    return padrao ? { prod: padrao, minimo: 0 } : null;
}

// Fidelidade: batata favorita recente (2+ vezes e em 40% dos últimos 10 pedidos); senão o adicional de batata
async function brindeFidelidade(idEstab, pedidos, ticket) {
    const candidatos = await brindeCandidatos(idEstab, brindeTeto(ticket));
    if (!candidatos.length) return null;
    const ultimos = pedidos.filter(p => p.status === 'F').slice(0, 10);
    let escolhido = candidatos[0];
    if (ultimos.length) {
        const vezes = await executeQuery(
            `SELECT id_produto, COUNT(DISTINCT id_pedido) AS n FROM pedido_item
              WHERE id_pedido IN (?) AND vl_unitario > 0 GROUP BY id_produto ORDER BY n DESC`,
            [ultimos.map(p => p.id_pedido)]);
        for (const v of vezes) {
            if (Number(v.n) < 2 || Number(v.n) / ultimos.length < 0.4) continue;
            const prod = candidatos.find(c => c.id_produto === v.id_produto);
            if (prod) { escolhido = prod; break; }
        }
    }
    return { prod: escolhido, minimo: ticket };
}

// 1º pedido sem mínimo; 2º e 3º exigem o ticket médio da loja se o anterior ficou abaixo dele
async function brindeMinimoBoasVindas(idEstab, pedidos) {
    if (!brindeDigitaisFinalizados(pedidos).length) return 0;
    const anterior = pedidos.find(p => p.status === 'F');
    const r = await executeQuery(
        `SELECT AVG(COALESCE(NULLIF(vl_subtotal, 0), vl_total - COALESCE(vl_entrega, 0))) AS ticket
           FROM pedido WHERE id_estabelecimento = ? AND status = 'F'`, [idEstab]);
    const ticket = Math.round(Number(r[0]?.ticket || 0) * 100) / 100;
    return anterior && Number(anterior.subtotal) < ticket ? ticket : 0;
}

// Devolve { brinde, faltam, feitos, meta, fase } (reaproveita o brinde que ainda está válido)
async function brindeOferecer(idEstab, telefone) {
    await brindeTabela;
    const fones = waVariantesBR(waNormalizarTelefone(telefone));
    const brindes = await brindeHistorico(idEstab, fones);
    const pedidos = await brindePedidos(idEstab, fones);
    const ciclo = brindeCiclo(pedidos, brindes);
    const semBrinde = { ...ciclo, brinde: null };

    if (brindeEmAndamento(brindes)) return semBrinde;
    const tipo = ciclo.fase === 'boas_vindas' ? 'NOVO' : (ciclo.faltam === 0 ? 'FIDELIDADE' : null);
    if (!tipo) return semBrinde;

    // 1º pedido digital: entrada leve e sem mínimo. Depois, teto proporcional ao ticket médio
    const qtdDigital = brindeDigitaisFinalizados(pedidos).length;
    let ticket = null;
    let teto = BRINDE_TETO_ENTRADA;
    let minimo = 0;
    if (qtdDigital > 0) {
        ticket = await ticketMedioCliente(idEstab, telefone);
        teto = brindeTeto(ticket);
        minimo = tipo === 'FIDELIDADE' || ticket >= BRINDE_TICKET_ALTO
            ? ticket
            : await brindeMinimoBoasVindas(idEstab, pedidos);
    }
    const etapa = tipo === 'NOVO' ? qtdDigital + 1 : null;
    const resposta = (token, nome, preco, min) => ({ ...ciclo, brinde: { token, tipo, etapa, nome, preco: Number(preco), minimo: min } });

    // Só reaproveita se o brinde aberto seguir a regra atual (mínimo e teto)
    const aberto = brindes.find(b => Number(b.valido) && !Number(b.usado) && b.tipo === tipo
        && emCentavos(b.valor_minimo) === emCentavos(minimo));
    if (aberto) {
        const pr = await executeQuery('SELECT nome, qtd, preco FROM produto WHERE id_produto = ?', [aberto.id_produto]);
        if (pr[0] && Number(pr[0].preco) <= teto && BRINDE_SEGURO.test(pr[0].nome) && !brindeBloqueado(pr[0].nome, '') && (pr[0].qtd === null || Number(pr[0].qtd) > 0)) {
            return resposta(aberto.token, pr[0].nome, pr[0].preco, Number(aberto.valor_minimo));
        }
    }

    const escolha = tipo === 'NOVO'
        ? await brindeBoasVindas(idEstab, pedidos, teto)
        : await brindeFidelidade(idEstab, pedidos, ticket);
    if (!escolha) return semBrinde;

    const token = crypto.randomBytes(12).toString('hex');
    await executeQuery(
        `INSERT INTO promo_brinde (id_estabelecimento, token, telefone, tipo, id_produto, valor_minimo, criado_em, expira_em)
         VALUES (?, ?, ?, ?, ?, ?, NOW(), NOW() + INTERVAL ? MINUTE)`,
        [idEstab, token, fones[0], tipo, escolha.prod.id_produto, minimo, BRINDE_MINUTOS]);
    return resposta(token, escolha.prod.nome, escolha.prod.preco, minimo);
}

// Confere o token. "folga" = segundos tolerados após expirar (tempo de enviar o pedido)
async function brindeConsultar(token, telefone, folga = 0) {
    await brindeTabela;
    const r = await executeQuery(
        `SELECT b.*, TIMESTAMPDIFF(SECOND, NOW(), b.expira_em) AS seg, (${BRINDE_USADO}) AS usado,
                pr.nome, pr.preco, pr.qtd AS estoque, e.slug
           FROM promo_brinde b
           INNER JOIN produto pr ON pr.id_produto = b.id_produto
           INNER JOIN estabelecimento e ON e.id_estabelecimento = b.id_estabelecimento
           LEFT JOIN pedido p ON p.id_pedido = b.id_pedido
          WHERE b.token = ? LIMIT 1`, [String(token || '').slice(0, 40)]);
    const b = r[0];
    if (!b || Number(b.usado) || Number(b.seg) + folga <= 0) return { motivo: 'expirado' };
    if (b.estoque !== null && Number(b.estoque) <= 0) return { motivo: 'esgotado' };
    if (telefone && !waVariantesBR(waNormalizarTelefone(telefone)).includes(b.telefone)) return { motivo: 'telefone' };
    return { b };
}

// Chamado na criação do pedido: entra como item de valor ZERO (não mexe em totais nem no Pix)
async function brindeAplicar(token, idPedido, idEstab, telefone, subtotal) {
    if (!token || !telefone) return;
    const { b } = await brindeConsultar(token, telefone, 120);
    if (!b || b.id_estabelecimento !== idEstab || Number(subtotal) + 0.009 < Number(b.valor_minimo)) return;

    // Reconfere a regra na hora de aplicar (token antigo ou duas abas abertas)
    const fones = waVariantesBR(waNormalizarTelefone(telefone));
    const brindes = await brindeHistorico(idEstab, fones);
    if (brindeEmAndamento(brindes.filter(x => x.id_pedido !== idPedido))) return;
    const faltam = brindeFaltam((await brindePedidos(idEstab, fones)).filter(p => p.id_pedido !== idPedido), brindes);
    if (b.tipo !== 'REATIVA' && (b.tipo === 'NOVO' ? faltam !== null : faltam !== 0)) return;
    const upd = await executeQuery(
        'UPDATE promo_brinde SET id_pedido = ?, usado_em = NOW() WHERE id = ? AND id_pedido <=> ?',
        [idPedido, b.id, b.id_pedido]);
    if (!upd.affectedRows) return;
    await executeQuery(
        'INSERT INTO pedido_item (id_pedido, id_produto, qtd, vl_unitario, vl_total, observacao) VALUES (?, ?, 1, 0, 0, ?)',
        [idPedido, b.id_produto, 'BRINDE GRÁTIS']);
}

app.get('/cardapio_digital/:slug/brinde', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        await brindeTabela;
        const slug = String(req.params.slug).toLowerCase();
        let placar = { faltam: null, feitos: null, meta: BRINDE_A_CADA, fase: null };
        const fone = waNormalizarTelefone(req.query.fone);
        if (waTelefoneValido(fone)) {
            const est = await executeQuery('SELECT id_estabelecimento FROM estabelecimento WHERE LOWER(TRIM(slug)) = ?', [slug]);
            if (est[0]) {
                const fones = waVariantesBR(fone);
                placar = brindeCiclo(await brindePedidos(est[0].id_estabelecimento, fones),
                    await brindeHistorico(est[0].id_estabelecimento, fones));
            }
        }
        const base = placar;
        if (!req.query.token) return res.json({ ...base, valido: false });
        const { b, motivo } = await brindeConsultar(req.query.token, req.query.fone);
        if (!b || String(b.slug).toLowerCase() !== slug)
            return res.json({ ...base, valido: false, motivo: motivo || 'expirado' });
        return res.json({ ...base, valido: true, nome: b.nome, preco: Number(b.preco), minimo: Number(b.valor_minimo), segundos: Number(b.seg) });
    } catch (e) {
        console.error('[Brinde]', e.message);
        return res.status(500).json({ error: 'Erro ao consultar o brinde.' });
    }
});

async function waSaudarSeNecessario(idEstab, sock, jid, telefone, nome, slot) {
    const ant = await executeQuery(
        'SELECT saudacao_enviada_em FROM whatsapp_contato_recente WHERE id_estabelecimento = ? AND telefone = ? LIMIT 1',
        [idEstab, telefone.slice(0, 25)]
    );
    const anterior = ant.length ? ant[0].saudacao_enviada_em : null;

    // "Reserva" atômica: se duas mensagens chegarem juntas, só uma saudação sai
    const upd = await executeQuery(
        `UPDATE whatsapp_contato_recente
            SET saudacao_enviada_em = NOW()
          WHERE id_estabelecimento = ? AND telefone = ?
            AND (saudacao_enviada_em IS NULL OR saudacao_enviada_em <= (NOW() - INTERVAL ${WA_SAUDACAO_HORAS} HOUR))`,
        [idEstab, telefone.slice(0, 25)]
    );
    if (!upd.affectedRows) return;

    try {
        const est = await executeQuery('SELECT nome, slug FROM estabelecimento WHERE id_estabelecimento = ? LIMIT 1', [idEstab]);
        const loja = est[0] || {};
        const primeiroNome = nome ? nome.split(/\s+/)[0] : '';
        const linhas = [
            `Olá${primeiroNome ? ', ' + primeiroNome : ''}! 👋 Aqui é da *${loja.nome || 'nossa lanchonete'}*.`,
            'Recebemos sua mensagem e já já um atendente te responde. 😊'
        ];
        if (loja.slug) {
            let brinde = null;
            let placar = null;
            try {
                const hs = await executeQuery('SELECT horario_abertura, horario_fechamento, fuso_horario_cidade FROM estabelecimento WHERE id_estabelecimento = ?', [idEstab]);
                const semana = await carregarHorariosSemana(idEstab, hs[0].horario_abertura, hs[0].horario_fechamento);
                // loja fechada não oferece: o prazo venceria antes de dar para pedir
                if (avaliarHorarioAgora(semana, agoraNoFuso(hs[0].fuso_horario_cidade)).aberto) {
                    placar = await brindeOferecer(idEstab, telefone);
                    brinde = placar.brinde;
                } else {
                    await brindeTabela;
                    const fones = waVariantesBR(waNormalizarTelefone(telefone));
                    placar = brindeCiclo(await brindePedidos(idEstab, fones), await brindeHistorico(idEstab, fones));
                }
            } catch (e) {
                console.error('[Brinde] Falha ao oferecer:', e.message);
            }
            if (brinde) {
                const reais = (v) => `R$ ${Number(v).toFixed(2).replace('.', ',')}`;
                const item = `*${brinde.nome}* (${reais(brinde.preco)})`;
                const titulo = brinde.tipo !== 'NOVO'
                    ? `🎉 Você completou ${BRINDE_A_CADA} pedidos no cardápio digital! ${item} sai *de graça* no próximo.`
                    : brinde.etapa === 1
                        ? `🎁 ${item} sai *de graça* no seu primeiro pedido pelo cardápio!`
                        : `🎁 ${item} sai *de graça* pelo cardápio digital!`;
                // o brinde vem primeiro: substitui a saudação padrão para o cliente não ficar só esperando
                linhas.length = 0;
                linhas.push(
                    `Oi${primeiroNome ? ', ' + primeiroNome : ''}! 👋 Aqui é da *${loja.nome || 'nossa lanchonete'}*.`,
                    titulo);
                linhas.push(
                    brinde.minimo > 0
                        ? `Em pedidos a partir de ${reais(brinde.minimo)} (sem contar a entrega).`
                        : 'Sem valor mínimo.',
                    `👉 ${WA_URL_CARDAPIO(loja.slug)}?brinde=${brinde.token}`,
                    `⏱️ Vale por *${BRINDE_MINUTOS} minutos*. Paga no dinheiro, cartão ou Pix.`,
                    '',
                    'Se preferir, é só aguardar que um atendente te responde. 😊');
            } else {
                linhas.push('', `Quer atendimento mais rápido? Peça pelo cardápio digital: ${WA_URL_CARDAPIO(loja.slug)}`);
                if (placar && placar.fase === 'fidelidade' && placar.faltam > 0) {
                    linhas.push(`📊 Você já fez *${placar.feitos} de ${placar.meta} pedido(s)* pelo cardápio digital — faltam apenas *${placar.faltam}* para ganhar seu próximo brinde grátis!`);
                }
            }
        }
        await sock.sendMessage(jid, { text: linhas.join('\n') });
        // guarda o aparelho que enviou o brinde (é por ele que sai o lembrete)
        const enviado = linhas.find(l => l.includes('?brinde='));
        if (enviado) {
            await executeQuery('UPDATE promo_brinde SET id_slot = ? WHERE token = ?',
                [waNormalizarSlot(slot), enviado.split('?brinde=')[1]])
                .catch(e => console.error('[Brinde] Falha ao gravar slot:', e.message));
        }
    } catch (e) {
        // Não conseguiu enviar: devolve o carimbo anterior para tentar de novo na próxima mensagem
        console.error(`[WhatsApp ${idEstab}] Falha ao enviar saudação:`, e.message);
        try {
            await executeQuery(
                'UPDATE whatsapp_contato_recente SET saudacao_enviada_em = ? WHERE id_estabelecimento = ? AND telefone = ?',
                [anterior, idEstab, telefone.slice(0, 25)]
            );
        } catch (e2) { /* ignora */ }
    }
}

// ================== AUTOMAÇÕES DO ROBÔ ==================
const WA_PAUSA_HORAS = 2;
const WA_REATIVA_INICIO = '18:30';
const WA_REATIVA_FIM = '20:00';        // janela: cobre reinício do servidor e loja que abre depois das 18:30
const WA_REATIVA_MAX_DIA = 5;
const waIdsDoRobo = new Set();         // messageId enviados pelo robô (30s)

// O ID é definido antes do envio, para o eco (fromMe) nunca ser confundido com o atendente
function waMarcarEnviosDoRobo(sock, B) {
    const original = sock.sendMessage.bind(sock);
    sock.sendMessage = async (jid, conteudo, opcoes = {}) => {
        const id = opcoes.messageId || (B.generateMessageIDV2
            ? B.generateMessageIDV2(sock.user?.id)
            : '3EB0' + crypto.randomBytes(9).toString('hex').toUpperCase());
        waIdsDoRobo.add(id);
        try {
            return await original(jid, conteudo, { ...opcoes, messageId: id });
        } finally {
            setTimeout(() => waIdsDoRobo.delete(id), 30 * 1000);
        }
    };
}

const waFonesContato = (telefone) => waVariantesBR(waNormalizarTelefone(telefone)).map(f => f.slice(0, 25));

async function waPausarContato(idEstab, telefone, slot) {
    await executeQuery(
        `INSERT INTO whatsapp_contato_recente (id_estabelecimento, telefone, ultimo_slot, pausado_ate)
         VALUES (?, ?, ?, NOW() + INTERVAL ${WA_PAUSA_HORAS} HOUR)
         ON DUPLICATE KEY UPDATE pausado_ate = VALUES(pausado_ate)`,
        [idEstab, telefone.slice(0, 25), slot]);
}

async function waContatoPausado(idEstab, telefone) {
    const r = await executeQuery(
        `SELECT 1 FROM whatsapp_contato_recente
          WHERE id_estabelecimento = ? AND telefone IN (?) AND pausado_ate > NOW() LIMIT 1`,
        [idEstab, waFonesContato(telefone)]);
    return r.length > 0;
}

// Encerra a pausa e zera a saudação, para o link sair na hora
async function waRetomarContato(idEstab, telefone) {
    await executeQuery(
        `UPDATE whatsapp_contato_recente SET pausado_ate = NULL, saudacao_enviada_em = NULL
          WHERE id_estabelecimento = ? AND telefone IN (?)`,
        [idEstab, waFonesContato(telefone)]);
}

async function waLojaAberta(idEstab) {
    const [e] = await executeQuery(
        `SELECT nome, slug, horario_abertura, horario_fechamento, fuso_horario_cidade
           FROM estabelecimento WHERE id_estabelecimento = ?`, [idEstab]);
    if (!e || !e.slug) return null;
    const semana = await carregarHorariosSemana(idEstab, e.horario_abertura, e.horario_fechamento);
    return avaliarHorarioAgora(semana, agoraNoFuso(e.fuso_horario_cidade)).aberto ? e : null;
}

async function waNomeContato(idEstab, telefone) {
    const [c] = await executeQuery(
        `SELECT nome_whatsapp FROM whatsapp_contato_recente
          WHERE id_estabelecimento = ? AND telefone IN (?) AND nome_whatsapp IS NOT NULL LIMIT 1`,
        [idEstab, waFonesContato(telefone)]);
    return String(c?.nome_whatsapp || '').trim();
}

const waOi = (nome) => {
    const primeiro = String(nome || '').trim().split(/\s+/)[0];
    return primeiro && primeiro !== '-' ? `Oi ${primeiro}` : 'Oi';
};

// ---- Lembrete: faltando 10 min para o brinde expirar ----
async function waLembrarBrindes() {
    await brindeTabela;
    const lista = await executeQuery(
        `SELECT b.id, b.id_estabelecimento, b.telefone, b.token, b.id_slot, pr.nome,
                TIMESTAMPDIFF(SECOND, b.criado_em, NOW()) AS idade
           FROM promo_brinde b INNER JOIN produto pr ON pr.id_produto = b.id_produto
          WHERE b.lembrete_enviado = 0 AND b.id_slot IS NOT NULL AND b.usado_em IS NULL
            AND b.expira_em <= NOW() + INTERVAL 10 MINUTE AND b.expira_em > NOW() + INTERVAL 7 MINUTE
            AND (pr.qtd IS NULL OR pr.qtd > 0)`);
    for (const b of lista) {
        try {
            const idEstab = b.id_estabelecimento;
            const sessao = waSessaoConectada(idEstab, b.id_slot);
            if (!sessao || await waContatoPausado(idEstab, b.telefone)) continue;
            const loja = await waLojaAberta(idEstab);
            if (!loja) continue;

            // já fez pedido depois que o brinde saiu?
            const fones = waVariantesBR(b.telefone);
            const pedidos = await executeQuery(
                `SELECT fone_cliente FROM pedido
                  WHERE id_estabelecimento = ? AND status <> 'C' AND dt_pedido >= ? AND ${SQL_FONE8}`,
                [idEstab, waBrasiliaTexto(-Number(b.idade) * 1000), fones[0].slice(-8)]);
            if (pedidos.some(p => waMesmoFone(p.fone_cliente, fones))) continue;

            // reserva antes de enviar: nunca sai duas vezes
            const upd = await executeQuery(
                'UPDATE promo_brinde SET lembrete_enviado = 1 WHERE id = ? AND lembrete_enviado = 0', [b.id]);
            if (!upd.affectedRows) continue;
            const jid = await waResolverJid(sessao.sock, b.telefone);
            if (!jid) continue;
            const nome = await waNomeContato(idEstab, b.telefone);
            await sessao.sock.sendMessage(jid, {
                text: `⏰ ${waOi(nome)}! Seu brinde (*${b.nome}*) no cardápio digital expira em *10 minutinhos*. Se ainda quiser aproveitar hoje, é só fechar por aqui: ${WA_URL_CARDAPIO(loja.slug)}?brinde=${b.token}`
            });
        } catch (e) {
            console.error(`[Lembrete brinde ${b.id}]`, e.message);
        }
    }
}

// ---- Reativação de clientes sumidos (15 a 45 dias) ----
// Usa o brinde normal quando o cliente tem direito; senão cria um de reativação (mínimo = ticket médio)
async function waBrindeReativacao(idEstab, telefone) {
    const normal = await brindeOferecer(idEstab, telefone);
    if (normal.brinde) return normal.brinde;

    const fones = waVariantesBR(waNormalizarTelefone(telefone));
    if (brindeEmAndamento(await brindeHistorico(idEstab, fones))) return null;
    const ticket = await ticketMedioCliente(idEstab, telefone);
    const escolha = await brindeFidelidade(idEstab, await brindePedidos(idEstab, fones), ticket);
    if (!escolha) return null;
    const token = crypto.randomBytes(12).toString('hex');
    await executeQuery(
        `INSERT INTO promo_brinde (id_estabelecimento, token, telefone, tipo, id_produto, valor_minimo, criado_em, expira_em)
         VALUES (?, ?, ?, 'REATIVA', ?, ?, NOW(), NOW() + INTERVAL ? MINUTE)`,
        [idEstab, token, fones[0], escolha.prod.id_produto, ticket, BRINDE_MINUTOS]);
    return { token, nome: escolha.prod.nome, minimo: ticket };
}

async function waCandidatosReativacao(idEstab) {
    const DIA = 24 * 60 * 60 * 1000;
    const pedidos = await executeQuery(
        `SELECT fone_cliente, nome_cliente, status,
                DATE_FORMAT(dt_pedido, '%Y-%m-%d %H:%i:%s') AS quando
           FROM pedido
          WHERE id_estabelecimento = ? AND status <> 'C' AND dt_pedido >= ?
          ORDER BY dt_pedido DESC`,
        [idEstab, waBrasiliaTexto(-45 * DIA)]);

    const clientes = new Map();   // 8 últimos dígitos
    for (const p of pedidos) {
        const fone = waNormalizarTelefone(p.fone_cliente);
        if (fone.length < 8) continue;
        const chave = fone.slice(-8);
        const c = clientes.get(chave) || { ultimo: p.quando, fone: null, nome: p.nome_cliente, finalizado: false };
        if (!c.fone && waTelefoneValido(fone)) c.fone = fone;
        if (p.status === 'F') c.finalizado = true;
        clientes.set(chave, c);
    }
    const limite = waBrasiliaTexto(-15 * DIA);
    return [...clientes.values()]
        .filter(c => c.fone && c.finalizado && c.ultimo <= limite)
        .sort((a, b) => b.ultimo.localeCompare(a.ultimo));
}

async function waReativarLoja(idEstab) {
    if (!await waLojaAberta(idEstab)) return;
    const hoje = waBrasiliaTexto().slice(0, 10);
    const [ja] = await executeQuery(
        `SELECT COUNT(*) AS n FROM whatsapp_contato_recente
          WHERE id_estabelecimento = ? AND reativacao_enviada_em >= ?`, [idEstab, `${hoje} 00:00:00`]);
    let restam = WA_REATIVA_MAX_DIA - Number(ja.n);
    if (restam <= 0) return;

    for (const c of await waCandidatosReativacao(idEstab)) {
        if (restam <= 0) break;
        try {
            const fones = waFonesContato(c.fone);
            const [bloqueio] = await executeQuery(
                `SELECT 1 FROM whatsapp_contato_recente
                  WHERE id_estabelecimento = ? AND telefone IN (?)
                    AND (pausado_ate > NOW() OR reativacao_enviada_em >= ?) LIMIT 1`,
                [idEstab, fones, waBrasiliaTexto(-30 * 24 * 60 * 60 * 1000)]);
            if (bloqueio) continue;

            const slot = await waSlotPreferido(idEstab, c.fone);
            const sessao = waSessaoConectada(idEstab, slot) || waSessaoConectada(idEstab);
            const loja = await waLojaAberta(idEstab);
            if (!sessao || !loja) return;
            const jid = await waResolverJid(sessao.sock, c.fone);
            if (!jid) continue;
            const brinde = await waBrindeReativacao(idEstab, c.fone);
            if (!brinde) continue;

            // carimba antes de enviar (conta no limite do dia e evita saudação repetida na resposta)
            const [contato] = await executeQuery(
                'SELECT telefone FROM whatsapp_contato_recente WHERE id_estabelecimento = ? AND telefone IN (?) LIMIT 1',
                [idEstab, fones]);
            await executeQuery(
                `INSERT INTO whatsapp_contato_recente (id_estabelecimento, telefone, ultimo_slot, reativacao_enviada_em, saudacao_enviada_em)
                 VALUES (?, ?, ?, ?, NOW())
                 ON DUPLICATE KEY UPDATE reativacao_enviada_em = VALUES(reativacao_enviada_em), saudacao_enviada_em = NOW()`,
                [idEstab, contato ? contato.telefone : fones[0], sessao.slot, waBrasiliaTexto()]);
            restam--;

            const nome = await waNomeContato(idEstab, c.fone) || c.nome;
            const minimo = brinde.minimo > 0
                ? ` em pedidos a partir de R$ ${brinde.minimo.toFixed(2).replace('.', ',')}` : '';
            await sessao.sock.sendMessage(jid, {
                text: `🍔 ${waOi(nome)}, bateu aquela saudade por aqui! Preparamos um presente especial para você matar a fome hoje no nosso cardápio digital: ${WA_URL_CARDAPIO(loja.slug)}?brinde=${brinde.token}\n\n🎁 *${brinde.nome}* grátis${minimo}. Vale por ${BRINDE_MINUTOS} minutos.`
            });
            await executeQuery('UPDATE promo_brinde SET id_slot = ? WHERE token = ?', [sessao.slot, brinde.token]);
            await waEsperar(15000 + Math.floor(Math.random() * 15001));
        } catch (e) {
            console.error(`[Reativação ${idEstab}]`, e.message);
        }
    }
}

let waLembreteRodando = false;
let waReativacaoRodando = false;
setInterval(async () => {
    if (waLembreteRodando) return;
    waLembreteRodando = true;
    try {
        if (await waTabelasProntas) await waLembrarBrindes();
    } catch (e) {
        console.error('[Lembrete brinde]', e.message);
    } finally {
        waLembreteRodando = false;
    }
}, 60 * 1000);

setInterval(async () => {
    const hora = waBrasiliaTexto().slice(11, 16);
    if (waReativacaoRodando || hora < WA_REATIVA_INICIO || hora > WA_REATIVA_FIM) return;
    waReativacaoRodando = true;
    try {
        if (!(await waTabelasProntas)) return;
        const lojas = new Set([...waSessoes.values()].filter(x => x.status === 'CONECTADO').map(x => x.id));
        for (const id of lojas) await waReativarLoja(id);
    } catch (e) {
        console.error('[Reativação]', e.message);
    } finally {
        waReativacaoRodando = false;
    }
}, 60 * 1000);

// dt_pedido é gravado em horário de Brasília (UTC-3) sem fuso; esta função faz o mesmo cálculo
function waBrasiliaTexto(deslocamentoMs = 0) {
    return new Date(Date.now() - 3 * 60 * 60 * 1000 + deslocamentoMs).toISOString().slice(0, 19).replace('T', ' ');
}

const WA_SQL_FONE_SO_DIGITOS = "REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(p.fone_cliente, '(', ''), ')', ''), '-', ''), ' ', ''), '+', '')";

// Pedido ativo (A/P/E) das últimas 2h deste telefone -> grava pino + link do Google Maps em pedido.rota
async function waSalvarPinoNoPedido(idEstab, telefone, latitude, longitude) {
    const c = coordsValidas(latitude, longitude);
    if (!c) return null;
    const rows = await executeQuery(
        `SELECT p.id_pedido
           FROM pedido p
          WHERE p.id_estabelecimento = ?
            AND p.status IN ('A','P','E')
            AND p.dt_pedido >= ?
            AND p.fone_cliente IS NOT NULL
            AND RIGHT(${WA_SQL_FONE_SO_DIGITOS}, 8) = ?
          ORDER BY p.id_pedido DESC
          LIMIT 1`,
        [idEstab, waBrasiliaTexto(-2 * 60 * 60 * 1000), telefone.slice(-8)]
    );
    if (!rows.length) return null;
    const idPedido = rows[0].id_pedido;
    const link = `https://www.google.com/maps?q=${c.lat},${c.lng}`;
    await executeQuery('UPDATE pedido SET rota = ? WHERE id_pedido = ? AND id_estabelecimento = ?', [link, idPedido, idEstab]);
    console.log(`📍 [WhatsApp ${idEstab}] Pino do pedido #${idPedido} salvo pelo WhatsApp.`);
    return idPedido;
}

// ----------------------------------------------------------------------------------
// PEDIDO LANÇADO NO PDV: resumo + Pix (copia e cola + QR) + link de localização
// ----------------------------------------------------------------------------------
function waChamarHandler(handler, body) {
    const chamada = new Promise((resolve) => {
        let status = 200;
        const res = {
            status(c) { status = c; return res; },
            json(d) { resolve({ status, data: d }); return res; },
            sendStatus(c) { resolve({ status: c, data: null }); return res; }
        };
        Promise.resolve(handler({ body, headers: {}, query: {}, params: {} }, res))
            .catch((e) => resolve({ status: 500, data: { error: e.message } }));
    });
    return waComTimeout(chamada, 60000, 'geração do Pix');
}

function waMontarResumoPedido(p, itens, loja, { pixOnline }) {
    const itensTxt = itens.map((i) => {
        const extras = String(i.observacao || '')
            .split(/\r?\n|\s\|\s/).map((l) => l.trim()).filter(Boolean)
            .map((l) => `   _${l.replace(/^[-+]\s*/, '')}_`);
        return [`${parseInt(i.qtd, 10) || 0}x ${i.nome_produto}`, ...extras].join('\n');
    }).join('\n');

    const entrega = pedidoTemEntrega(p.vl_entrega, p.local_consumo);
    const retirada = String(p.local_consumo || '').toUpperCase() === 'RETIRADA';
    const primeiroNome = String(p.nome_cliente || '').trim().split(/\s+/)[0];

    const linhas = [
        `*Pedido #${p.id_pedido}* — ${loja.nome || ''}`.trim(),
        `Olá${/\p{L}/u.test(primeiroNome) ? ', ' + primeiroNome : ''}! Recebemos o seu pedido ✅`,
        '',
        '*Itens*',
        itensTxt
    ];
    if (entrega) linhas.push('', `*Entrega*\n${p.endereco_entrega || '(endereço a confirmar)'}`);
    else if (retirada) linhas.push('', '*Retirada no local*');
    else if (p.numero_mesa) linhas.push('', `*Mesa ${p.numero_mesa}*`);
    if (p.observacao && String(p.observacao).trim()) linhas.push('', `*Obs.:* ${String(p.observacao).trim()}`);

    linhas.push('', `*Pagamento:* ${p.forma_pagamento || 'A combinar'}`);
    if (Number(p.vl_entrega) > 0) {
        linhas.push(`Subtotal: ${formatarBRL(p.vl_subtotal)}`, `Entrega: ${formatarBRL(p.vl_entrega)}`);
    }
    linhas.push(`*Total: ${formatarBRL(p.vl_total)}*`);
    if (Number(p.troco) > 0) {
        linhas.push(`Troco: levar troco para ${formatarBRL(p.dinheiro)} (troco de ${formatarBRL(p.troco)})`);
    }
    if (pixOnline) linhas.push('', '💠 O QR Code e o código *Pix Copia e Cola* vão nas próximas mensagens.');
    if (entrega) {
        linhas.push('', `📍 Se o endereço estiver correto, não precisa responder. Se precisar corrigir ou enviar sua localização, toque no link:\n${WA_URL_LOCALIZACAO(p.id_pedido)}`);
    }
    return linhas.join('\n');
}

// Retorna { enviado, motivo?, pix? }. Nunca lança erro (roda "em segundo plano" após criar o pedido).
async function waEnviarPedidoPdv(idEstab, idPedido, { gerarPix = false } = {}) {
    try {
        if (!waSessaoConectada(idEstab)) {
            console.log(`[WhatsApp ${idEstab}] Pedido #${idPedido}: WhatsApp da loja desconectado, nada enviado.`);
            return { enviado: false, motivo: 'whatsapp_desconectado' };
        }

        const peds = await executeQuery(
            `SELECT p.*, e.nome AS nome_estab, e.mp_access_token
               FROM pedido p
               INNER JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
              WHERE p.id_pedido = ? AND p.id_estabelecimento = ? LIMIT 1`,
            [idPedido, idEstab]
        );
        if (!peds.length) return { enviado: false, motivo: 'pedido_nao_encontrado' };
        const p = peds[0];
        const telefone = waNormalizarTelefone(p.fone_cliente);
        if (!waTelefoneValido(telefone)) return { enviado: false, motivo: 'telefone_invalido' };

        // Mesmo aparelho em que o cliente falou por último (fallback: slot do pedido / outro aparelho conectado)
        const slot = await waSlotPreferido(idEstab, telefone, p.slot_whatsapp);
        executeQuery('UPDATE pedido SET slot_whatsapp = ? WHERE id_pedido = ? AND id_estabelecimento = ?', [slot, idPedido, idEstab])
            .catch((e) => console.warn(`[WhatsApp ${idEstab}] Não gravou slot_whatsapp do pedido #${idPedido}:`, e.message));

        const itens = await executeQuery(
            `SELECT i.qtd, o.nome AS nome_produto, i.observacao
               FROM pedido_item i
               INNER JOIN produto o ON o.id_produto = i.id_produto
              WHERE i.id_pedido = ?
              ORDER BY i.id_item`,
            [idPedido]
        );

        const ehPix = String(p.forma_pagamento || '').toUpperCase().includes('PIX');
        // Só gera Pix com comissão se a loja tem a PRÓPRIA credencial do Mercado Pago:
        // sem ela o /pix/gerar cairia no token da plataforma (dinheiro na conta errada e sem application_fee)
        const lojaTemTokenProprio = !!p.mp_access_token && p.mp_access_token !== process.env.MP_ACCESS_TOKEN;
        const querPixOnline = gerarPix && ehPix && Number(p.vl_total) > 0;
        if (querPixOnline && !lojaTemTokenProprio) {
            console.warn(`[WhatsApp ${idEstab}] Pedido #${idPedido}: loja sem token próprio do Mercado Pago, Pix online não gerado.`);
        }

        // Gera o Pix ANTES de enviar o resumo, para o resumo já avisar se o QR vai (ou não) chegar
        let pix = null;
        if (querPixOnline && lojaTemTokenProprio) {
            const r = await waChamarHandler(pixGerarHandler, {
                id_pedido: p.id_pedido,
                id_estabelecimento: idEstab,
                transaction_amount: Number(p.vl_total),
                description: `Pedido #${p.id_pedido} - ${p.nome_estab || 'Lanchonete'}`.slice(0, 200),
                payer: { first_name: p.nome_cliente && p.nome_cliente !== '-' ? p.nome_cliente : 'Cliente' }
            });
            if (r.status === 200 && r.data && r.data.mp_qr_code) pix = r.data;
            else console.error(`[WhatsApp ${idEstab}] Pedido #${idPedido}: Pix não gerado (status ${r.status}):`, JSON.stringify(r.data));
        }

        const resumo = waMontarResumoPedido(p, itens, { nome: p.nome_estab }, { pixOnline: !!pix });
        const okResumo = await waEnviarTexto(idEstab, telefone, resumo, slot);
        if (!okResumo) return { enviado: false, motivo: 'falha_no_envio' };

        if (pix) {
            await waEsperar(1000);
            let imagem;
            try {
                imagem = pix.mp_qr_code_base64
                    ? Buffer.from(pix.mp_qr_code_base64, 'base64')
                    : await QRCode.toBuffer(pix.mp_qr_code, { width: 480, margin: 2 });
            } catch (e) { imagem = null; }
            if (imagem) {
                await waEnviarImagem(idEstab, telefone, imagem, `QR Code Pix — ${formatarBRL(p.vl_total)}\nOu copie o código na próxima mensagem 👇`, slot);
                await waEsperar(1000);
            }
            // Código em mensagem SEPARADA e sozinha: o cliente toca e copia
            await waEnviarTexto(idEstab, telefone, String(pix.mp_qr_code), slot);
        } else if (querPixOnline) {
            await waEsperar(800);
            await waEnviarTexto(idEstab, telefone, 'Não consegui gerar o QR Code do Pix agora. Nossa atendente já te passa os dados para pagamento. 🙏', slot);
        }

        return { enviado: true, pix: !!pix };
    } catch (e) {
        console.error(`[WhatsApp ${idEstab}] Erro ao enviar pedido #${idPedido}:`, e.message);
        return { enviado: false, motivo: 'erro', detalhe: e.message };
    }
}

// ----------------------------------------------------------------------------------
// AVISOS DE STATUS (P = Em Produção, E = Saiu para entrega, F = Finalizado)
// ----------------------------------------------------------------------------------
// Link público de acompanhamento ao vivo (enviado quando o pedido sai para entrega)
const RASTREIO_URL_BASE = String(process.env.RASTREIO_URL_BASE || 'https://cardapio-cliente.vercel.app/rastrear').replace(/\/+$/, '');

// Cliente confirmou a localização com o pedido já na rua: manda o rastreio
async function waEnviarRastreioAposConfirmar(idPedido) {
    try {
        const [p] = await executeQuery(
            'SELECT id_estabelecimento, fone_cliente, status, vl_entrega, local_consumo, slot_whatsapp FROM pedido WHERE id_pedido = ?', [idPedido]);
        if (!p || p.status !== 'E' || !pedidoTemEntrega(p.vl_entrega, p.local_consumo)) return;
        const telefone = waNormalizarTelefone(p.fone_cliente);
        if (!waTelefoneValido(telefone) || !waSessaoConectada(p.id_estabelecimento)) return;
        const slot = await waSlotPreferido(p.id_estabelecimento, telefone, p.slot_whatsapp);
        await waEnviarTexto(p.id_estabelecimento, telefone,
            `📍 Acompanhe seu pedido #${idPedido} ao vivo no mapa:\n${avalLink(idPedido)}`, slot);
    } catch (e) {
        console.error(`[Rastreio] Falha ao enviar link do pedido #${idPedido}:`, e.message);
    }
}

async function waNotificarStatus(idEstab, idPedido, status) {
    try {
        if (!['P', 'E', 'F'].includes(status)) return;
        if (!waSessaoConectada(idEstab)) return;

        const rows = await executeQuery(
            `SELECT p.id_pedido, p.nome_cliente, p.fone_cliente, p.local_consumo, p.vl_entrega, p.rota, p.slot_whatsapp,
                    (SELECT u.nome FROM motorista m JOIN usuario u ON u.id_usuario = m.id_usuario
                      WHERE m.id_motorista = p.id_motorista LIMIT 1) AS nome_motorista,
                    e.nome AS nome_estab
               FROM pedido p
               INNER JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
              WHERE p.id_pedido = ? AND p.id_estabelecimento = ? LIMIT 1`,
            [idPedido, idEstab]
        );
        if (!rows.length) return;
        const p = rows[0];
        const telefone = waNormalizarTelefone(p.fone_cliente);
        if (!waTelefoneValido(telefone)) return;

        const primeiroNome = String(p.nome_cliente || '').trim().split(/\s+/)[0];
        const saudacao = primeiroNome && primeiroNome !== '-' ? `, ${primeiroNome}` : '';
        const retirada = String(p.local_consumo || '').toUpperCase() === 'RETIRADA';
        let texto;

        if (status === 'P') {
            texto = `👨‍🍳 *Pedido #${p.id_pedido} em preparo!*\nJá estamos preparando o seu pedido${saudacao}. Avisamos quando sair. 😋`;
        } else if (status === 'E') {
            if (retirada) {
                texto = `✅ *Pedido #${p.id_pedido} pronto!*\nPode vir retirar${saudacao}. Estamos te esperando! 🍔`;
            } else {
                const moto = String(p.nome_motorista || '').trim().split(/\s+/)[0];
                texto = `🛵 *Pedido #${p.id_pedido} saiu para entrega!*\n` +
                    (moto ? `Seu motoboy é o(a) *${moto}*. ` : '') +
                    'Fique de olho, já já ele chega aí!' +
                    (String(p.rota || '').trim() ? `\n\n📍 Acompanhe ao vivo no mapa:\n${avalLink(p.id_pedido)}` : '');
            }
        } else {
            texto = `✅ *Pedido #${p.id_pedido} finalizado!*\nObrigado pela preferência${saudacao}! 🍔❤️` +
                `\n\n⭐ *Como foi?* Avalie aqui:\n${avalLink(p.id_pedido)}` +
                `\n\nOu responda com uma nota de 1 a 5. Ex.: *5 - estava ótimo*`;
        }

        if ((status === 'P' || status === 'E') && !String(p.rota || '').trim()
            && pedidoTemEntrega(p.vl_entrega, p.local_consumo)) {
            texto += `\n\n⚠️ *Falta confirmar sua localização!* Toque no link e confirme pra o motoboy achar você:\n${WA_URL_LOCALIZACAO(p.id_pedido)}`;
            if (status === 'E') texto += '\n\nAssim que confirmar, mandamos o link pra acompanhar o motoboy.';
        }

        const slot = await waSlotPreferido(idEstab, telefone, p.slot_whatsapp);
        await waEnviarTexto(idEstab, telefone, texto, slot);
    } catch (e) {
        console.error(`[WhatsApp ${idEstab}] Falha ao avisar status do pedido #${idPedido}:`, e.message);
    }
}

// ----------------------------------------------------------------------------------
// ROTAS
// ----------------------------------------------------------------------------------
// Pareamento: por padrão aberto (a página pública do cardápio não tem login).
// Com WHATSAPP_EXIGIR_LOGIN=true, só o lojista logado (JWT) dono do slug pode ver o QR / desconectar.
async function waGuardaPareamento(req, res, next) {
    try {
        const slug = normalizarSlug(req.params.slug);
        const est = slug
            ? await executeQuery('SELECT id_estabelecimento FROM estabelecimento WHERE LOWER(TRIM(slug)) = ? LIMIT 1', [slug])
            : [];
        if (!est.length) return res.status(404).json({ error: 'Estabelecimento não encontrado.' });
        req.waIdEstab = est[0].id_estabelecimento;

        if (process.env.WHATSAPP_EXIGIR_LOGIN === 'true') {
            return token.ValidateJWT(req, res, () => {
                if (Number(req.id_estabelecimento) !== Number(req.waIdEstab)) {
                    return res.status(403).json({ error: 'Sem permissão para este estabelecimento.' });
                }
                next();
            });
        }
        return next();
    } catch (e) {
        return res.status(500).json({ error: e.message });
    }
}

// ?slot=1 (padrão) ou ?slot=2: cada cartão do painel conecta/consulta o seu aparelho sem mexer no outro
app.get(['/whatsapp/publico/:slug/status', '/whatsapp/publico/:slug/conectar'], waGuardaPareamento, async (req, res) => {
    const slot = waLerSlot(req);
    if (slot === null) return res.status(400).json({ error: 'Slot inválido. Use 1 ou 2.' });
    try {
        return res.json(await waObterStatus(req.waIdEstab, slot));
    } catch (e) {
        console.error(`[WhatsApp] Erro no status (slot ${slot}):`, e.message);
        return res.status(500).json({ status: 'DESCONECTADO', error: 'Não foi possível iniciar a conexão com o WhatsApp.' });
    }
});

app.post('/whatsapp/publico/:slug/desconectar', waGuardaPareamento, async (req, res) => {
    const slot = waLerSlot(req);
    if (slot === null) return res.status(400).json({ error: 'Slot inválido. Use 1 ou 2.' });
    try {
        await waEncerrarSessao(req.waIdEstab, { logout: true, limpar: true, slot });
        return res.json({ status: 'DESCONECTADO', slot, message: 'WhatsApp desconectado. Gere um novo QR Code para reconectar.' });
    } catch (e) {
        console.error(`[WhatsApp] Erro ao desconectar (slot ${slot}):`, e.message);
        return res.status(500).json({ error: 'Erro ao desconectar o WhatsApp.' });
    }
});

// PDV Delphi: últimos 15 contatos que mandaram mensagem (escolha em 1 clique na Sacola)
// Lista UNIFICADA: contatos dos dois aparelhos juntos, do mais recente para o mais antigo
// (o PDV não precisa saber de slot). '/whatsapp/contatos' é um apelido da mesma rota.
app.get(['/whatsapp/contatos-recentes', '/whatsapp/contatos'], token.ValidateJWT, async (req, res) => {
    try {
        await waTabelasProntas;
        const idEstab = Number(req.id_estabelecimento);
        const rows = await executeQuery(
            `SELECT telefone, nome_whatsapp, ultima_mensagem_em
               FROM whatsapp_contato_recente
              WHERE id_estabelecimento = ?
              ORDER BY ultima_mensagem_em DESC
              LIMIT 15`,
            [idEstab]
        );

        // DIAGNOSTICO (pode remover depois): mostra no log do Render o que a rota enxergou
        console.log(`[WhatsApp] contatos-recentes: token estab=${JSON.stringify(req.id_estabelecimento)} (${typeof req.id_estabelecimento}) -> ${rows.length} contato(s)`);
        if (rows.length === 0) {
            const geral = await executeQuery(
                'SELECT id_estabelecimento, COUNT(*) AS total FROM whatsapp_contato_recente GROUP BY id_estabelecimento'
            );
            console.log('[WhatsApp] contatos-recentes: tabela por estabelecimento =', JSON.stringify(geral));
        }

        res.set('Cache-Control', 'no-store');
        return res.json(rows);
    } catch (e) {
        console.error('[WhatsApp] Erro ao listar contatos recentes:', e.message);
        return res.status(500).json({ error: 'Erro ao listar contatos recentes.' });
    }
});

// Página pública "localização em 1 toque" (link enviado no resumo do pedido)
const waLimiteLocalizacao = new Map();   // pedido -> [timestamps]
// O que a página do link mostra. Sem assinatura válida, não devolve endereço nenhum.
app.get('/pedidos/publico/:id/localizacao', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const idPedido = parseInt(req.params.id, 10) || 0;
        if (!locAutorizado(idPedido, req.query.k)) return res.json({ pode_editar: false });

        const [p] = await executeQuery(
            `SELECT endereco_entrega FROM pedido
              WHERE id_pedido = ? AND status IN ('W','A','P','E') AND dt_pedido >= ? LIMIT 1`,
            [idPedido, waBrasiliaTexto(-12 * 60 * 60 * 1000)]);
        if (!p) return res.status(404).json({ error: 'Pedido não encontrado ou já encerrado.' });

        const e = locEnderecoAnterior(p.endereco_entrega);
        const soBairro = !e.numero && normalizarTexto(e.endereco) === 'turvo';
        const rua = soBairro ? '' : [e.endereco, e.bairro].filter(Boolean).join(', ');
        return res.json({
            pode_editar: true,
            endereco_atual: rua ? String(p.endereco_entrega).trim() : '',
            rua, numero: e.numero, referencia: e.referencia
        });
    } catch (e) {
        console.error('[Localização pública] GET:', e.message);
        return res.status(500).json({ error: 'Erro ao consultar o pedido.' });
    }
});

app.post('/pedidos/publico/:id/localizacao', async (req, res) => {
    try {
        const idPedido = parseInt(req.params.id, 10);
        if (!Number.isInteger(idPedido) || idPedido <= 0) return res.status(400).json({ error: 'Pedido inválido.' });

        const c = coordsValidas(req.body && req.body.latitude, req.body && req.body.longitude);
        if (!c) return res.status(400).json({ error: 'Localização inválida.' });

        // Freio simples: 10 envios / 10 min por pedido
        const agora = Date.now();
        const recentes = (waLimiteLocalizacao.get(idPedido) || []).filter((t) => agora - t < 10 * 60 * 1000);
        if (recentes.length >= 10) return res.status(429).json({ error: 'Muitas tentativas. Aguarde alguns minutos.' });
        recentes.push(agora);
        waLimiteLocalizacao.set(idPedido, recentes);
        if (waLimiteLocalizacao.size > 5000) waLimiteLocalizacao.clear();

        // Só pedidos em andamento e recentes (12h) aceitam localização por link público
        const rows = await executeQuery(
            `SELECT p.id_pedido, p.id_estabelecimento, p.fone_cliente, p.endereco_entrega, p.rota, e.latitude, e.longitude
               FROM pedido p
               INNER JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
              WHERE p.id_pedido = ? AND p.status IN ('W','A','P','E') AND p.dt_pedido >= ?
              LIMIT 1`,
            [idPedido, waBrasiliaTexto(-12 * 60 * 60 * 1000)]
        );
        if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado ou já encerrado.' });
        const ped = rows[0];

        // Antifraude: pino a mais de GEO_MAX_KM da loja é rejeitado
        if (ped.latitude != null && ped.longitude != null) {
            const km = haversineMetros(Number(ped.latitude), Number(ped.longitude), c.lat, c.lng) / 1000;
            if (km > GEO_MAX_KM) return res.status(400).json({ error: 'Essa localização está longe demais da loja. Confira se o GPS está correto.' });
        }

        const link = `https://www.google.com/maps?q=${c.lat},${c.lng}`;
        await executeQuery('UPDATE pedido SET rota = ? WHERE id_pedido = ?', [link, idPedido]);

        // Número, referência e endereço são opcionais (o front atual manda só o GPS)
        const body = req.body || {};
        const numero = endLimpar(body.numero, 20);
        const referencia = endLimpar(body.referencia, 255);
        const endereco = endLimpar(body.endereco, 255);
        if (locAutorizado(idPedido, body.k) && (numero || referencia || endereco)) {
            try {
                const dados = await locMontarDados({
                    idEstab: ped.id_estabelecimento, enderecoAnterior: ped.endereco_entrega,
                    body: { numero, referencia, endereco }, coords: c, preferirMapa: true
                });
                const limpo = endDados(dados);
                if ((numero || endereco) && limpo.endereco_texto) {
                    await executeQuery('UPDATE pedido SET endereco_entrega = ? WHERE id_pedido = ?',
                        [solEnderecoTexto(limpo).slice(0, 255), idPedido]);
                }
                await salvarEnderecoCliente({
                    idEstabelecimento: ped.id_estabelecimento, telefone: ped.fone_cliente,
                    latitude: c.lat, longitude: c.lng, dados, origem: 'WHATSAPP'
                });
            } catch (e) {
                // o pino já foi gravado: não devolve erro para o cliente
                console.error('[Localização pública] Falha ao salvar endereço:', e.message);
            }
        }

        // Aviso no WhatsApp em segundo plano (não atrasa nem derruba a resposta)
        if (ped.fone_cliente) {
            waEnviarTexto(ped.id_estabelecimento, ped.fone_cliente, 'Localização recebida e enviada ao motoboy ✅')
                .catch(() => {})
                .then(() => { if (!String(ped.rota || '').trim()) return waEnviarRastreioAposConfirmar(idPedido); });
        }
        return res.json({ sucesso: true, rota: link });
    } catch (e) {
        console.error('[Localização pública] Erro:', e.message);
        return res.status(500).json({ error: 'Erro ao salvar a localização.' });
    }
});


// ================================================================
// RASTREAMENTO AO VIVO DO MOTOBOY (estilo Uber)
//   - motoboy_localizacao: ÚLTIMA posição GPS de cada motoboy (1 linha por motoboy)
//   - POST /motoboy/localizacao            (JWT)  painel do motoboy envia a posição
//   - GET  /pedidos/publico/:id/rastrear   (pública) cliente acompanha o pedido
// Privacidade: pedido finalizado ('F'), cancelado ('C'), inexistente, fora de
// andamento ou com mais de 12h devolve só { expirado: true, status } — sem posição.
// ================================================================
const RASTREIO_STATUS_ATIVOS = ['E', 'P', 'A'];
// Só mostra a posição do motoboy enquanto ele está de fato em rota ('E').
// Para mostrar também em 'P'/'A', troque para ['E', 'P', 'A'].
const RASTREIO_STATUS_COM_MOTOBOY = ['E'];
const RASTREIO_VALIDADE_PEDIDO_MS = 12 * 60 * 60 * 1000;   // mesma janela do link de localização
const RASTREIO_POSICAO_VELHA_SEG = 180;                    // sem GPS há 3 min -> posicao_desatualizada
const RASTREIO_LIMITE_POR_MIN = 120;                       // consultas/min por pedido (polling a cada 5-8s cabe folgado)
const MOTOBOY_LOC_INTERVALO_MIN_MS = 1500;                 // ignora envios mais rápidos que isso

async function criarTabelaMotoboyLocalizacao() {
    await executeQuery(`
        CREATE TABLE IF NOT EXISTS motoboy_localizacao (
            id_motorista INT NOT NULL PRIMARY KEY,
            id_usuario INT NULL,
            id_estabelecimento INT NULL,
            latitude DECIMAL(10,7) NOT NULL,
            longitude DECIMAL(10,7) NOT NULL,
            precisao_m FLOAT NULL,
            velocidade_ms FLOAT NULL,
            rumo_graus FLOAT NULL,
            atualizado_em TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            KEY idx_motoboy_loc_usuario (id_usuario),
            KEY idx_motoboy_loc_atualizado (atualizado_em)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
}
const motoboyLocTabelaPronta = criarTabelaMotoboyLocalizacao().then(() => true).catch((e) => {
    console.error('[Rastreio] Falha ao criar tabela motoboy_localizacao:', e.message);
    return false;
});

// Higiene de privacidade: posição parada há mais de 24h não fica guardada
setInterval(async () => {
    try {
        if (!(await motoboyLocTabelaPronta)) return;
        await executeQuery('DELETE FROM motoboy_localizacao WHERE atualizado_em < (NOW() - INTERVAL 1 DAY)');
    } catch (e) {
        console.warn('[Rastreio] Limpeza de posições antigas falhou:', e.message);
    }
}, 60 * 60 * 1000).unref();

function numOpcional(v, min, max) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

// Motoboy (logado) envia a posição atual. Body: { latitude, longitude, precisao?, velocidade?, rumo? }
const motoboyLocUltimoEnvio = new Map();   // id_motorista -> timestamp
app.post('/motoboy/localizacao', token.ValidateJWT, async (req, res) => {
    try {
        const mot = await getMotoristaDoToken(req);
        if (!mot) return res.status(404).json(MOTOBOY_SEM_VINCULO);

        const b = req.body || {};
        const lat = b.latitude !== undefined ? b.latitude : b.lat;
        const lng = b.longitude !== undefined ? b.longitude : b.lng;
        const c = (lat === null || lat === undefined || lng === null || lng === undefined) ? null : coordsValidas(lat, lng);
        if (!c) return res.status(400).json({ error: 'Localização inválida.' });

        if (!(await motoboyLocTabelaPronta)) {
            return res.status(503).json({ error: 'Rastreamento indisponível no momento.' });
        }

        // Freio: envios muito colados são descartados (não é erro para o app)
        const agora = Date.now();
        const ultimo = motoboyLocUltimoEnvio.get(mot.id_motorista) || 0;
        if (agora - ultimo < MOTOBOY_LOC_INTERVALO_MIN_MS) return res.json({ ok: true, ignorado: 'muito_rapido' });
        motoboyLocUltimoEnvio.set(mot.id_motorista, agora);
        if (motoboyLocUltimoEnvio.size > 2000) motoboyLocUltimoEnvio.clear();

        // Offline e sem entrega em andamento: não guarda a posição (e apaga a que existir)
        if (String(mot.status_trabalho || '').toLowerCase() !== 'online') {
            const emRota = await executeQuery(
                "SELECT 1 FROM pedido WHERE id_motorista = ? AND status = 'E' LIMIT 1",
                [mot.id_motorista]
            );
            if (!emRota.length) {
                await executeQuery('DELETE FROM motoboy_localizacao WHERE id_motorista = ?', [mot.id_motorista]);
                return res.json({ ok: true, ignorado: 'offline' });
            }
        }

        await executeQuery(
            `INSERT INTO motoboy_localizacao
                (id_motorista, id_usuario, id_estabelecimento, latitude, longitude, precisao_m, velocidade_ms, rumo_graus, atualizado_em)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())
             ON DUPLICATE KEY UPDATE
                id_usuario = VALUES(id_usuario),
                id_estabelecimento = VALUES(id_estabelecimento),
                latitude = VALUES(latitude),
                longitude = VALUES(longitude),
                precisao_m = VALUES(precisao_m),
                velocidade_ms = VALUES(velocidade_ms),
                rumo_graus = VALUES(rumo_graus),
                atualizado_em = NOW()`,
            [
                mot.id_motorista,
                req.id_usuario || mot.id_usuario || null,
                mot.id_estabelecimento || null,
                c.lat,
                c.lng,
                numOpcional(b.precisao !== undefined ? b.precisao : b.accuracy, 0, 100000),
                numOpcional(b.velocidade !== undefined ? b.velocidade : b.speed, 0, 200),
                numOpcional(b.rumo !== undefined ? b.rumo : b.heading, 0, 360),
            ]
        );
        return res.json({ ok: true });
    } catch (e) {
        console.error('[Rastreio] Erro em POST /motoboy/localizacao:', e.message);
        return res.status(500).json({ error: 'Erro ao salvar a localização.' });
    }
});

// Cliente acompanha o pedido (link do WhatsApp). Pública, sem JWT.
const rastreioLimite = new Map();   // id_pedido -> [timestamps]
app.get('/pedidos/publico/:id/rastrear', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const idPedido = parseInt(req.params.id, 10);
        if (!Number.isInteger(idPedido) || idPedido <= 0) {
            return res.json({ expirado: true, status: null });
        }

        const rows = await executeQuery(
            `SELECT p.id_pedido,
                    p.status,
                    p.nome_cliente,
                    p.endereco_entrega,
                    p.local_consumo,
                    p.forma_pagamento,
                    p.vl_total,
                    p.id_motorista,
                    p.id_estabelecimento,
                    p.rota,
                    DATE_FORMAT(p.dt_pedido, '%d/%m/%Y às %H:%i') AS dt_pedido_fmt,
                    DATE_FORMAT(p.dt_pedido, '%H:%i') AS hora_pedido,
                    (p.dt_pedido >= ?) AS recente,
                    e.nome AS estabelecimento,
                    e.slug,
                    e.latitude AS loja_lat,
                    e.longitude AS loja_lng
               FROM pedido p
               INNER JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
              WHERE p.id_pedido = ?
              LIMIT 1`,
            [waBrasiliaTexto(-RASTREIO_VALIDADE_PEDIDO_MS), idPedido]
        );

        if (!rows.length) return res.json({ expirado: true, status: null });
        const p = rows[0];

        // Se o pedido foi cancelado ou tem mais de 12h, encerra
        if (p.status === 'C' || !Number(p.recente)) {
            return res.json({
                expirado: true,
                status: p.status || null,
                slug: p.slug || null
            });
        }

        let motoboyNome = null;
        if (p.id_motorista) {
            const nomeRows = await executeQuery(
                `SELECT u.nome FROM motorista m
                   LEFT JOIN usuario u ON u.id_usuario = m.id_usuario
                  WHERE m.id_motorista = ? LIMIT 1`,
                [p.id_motorista]
            );
            motoboyNome = String((nomeRows[0] && nomeRows[0].nome) || '').trim().split(/\s+/)[0] || null;
        }

        // Calcula previsão de tempo da loja até o cliente (se houver pino/endereço)
        let minutosEstimados = null;
        let distanciaKm = null;
        const destino = coordsDaRota(p.rota);
        if (destino && p.loja_lat != null && p.loja_lng != null) {
            const km = haversineMetros(Number(p.loja_lat), Number(p.loja_lng), destino.lat, destino.lng) / 1000;
            distanciaKm = Number((km * 1.3).toFixed(1));
            minutosEstimados = Math.max(8, Math.round((distanciaKm / 28) * 60) + 5);
        }

        // Verifica se há outra entrega na frente do mesmo motoboy
        let outraEntregaNaFrente = false;
        if (p.id_motorista && p.status === 'E') {
            const fila = await executeQuery(
                `SELECT 1 FROM pedido o
                  WHERE o.id_motorista = ?
                    AND o.id_estabelecimento = ?
                    AND o.status = 'E'
                    AND o.id_pedido <> ?
                    AND (o.dt_pedido < (SELECT dt_pedido FROM pedido WHERE id_pedido = ?)
                         OR (o.dt_pedido = (SELECT dt_pedido FROM pedido WHERE id_pedido = ?) AND o.id_pedido < ?))
                  LIMIT 1`,
                [p.id_motorista, p.id_estabelecimento, idPedido, idPedido, idPedido, idPedido]
            );
            outraEntregaNaFrente = fila.length > 0;
        }

        let posicao = null;
        if (p.id_motorista && p.status === 'E') {
            const loc = await executeQuery(
                `SELECT latitude, longitude, UNIX_TIMESTAMP(atualizado_em) AS ts
                   FROM motoboy_localizacao WHERE id_motorista = ? LIMIT 1`,
                [p.id_motorista]
            );
            posicao = loc[0] || null;
        }

        return res.json({
            motoboy_lat: posicao ? Number(posicao.latitude) : null,
            motoboy_lng: posicao ? Number(posicao.longitude) : null,
            motoboy_atualizado_em: posicao ? new Date(posicao.ts * 1000).toISOString() : null,
            expirado: false,
            id_pedido: p.id_pedido,
            status: p.status,
            estabelecimento: p.estabelecimento,
            slug: p.slug,
            nome_cliente: p.nome_cliente,
            endereco_entrega: p.endereco_entrega,
            local_consumo: p.local_consumo,
            forma_pagamento: p.forma_pagamento,
            vl_total: Number(p.vl_total || 0),
            dt_pedido_fmt: p.dt_pedido_fmt,
            hora_pedido: p.hora_pedido,
            motoboy_nome: motoboyNome,
            minutos_estimados: minutosEstimados,
            distancia_km: distanciaKm,
            tem_destino: !!destino,
            outra_entrega_na_frente: outraEntregaNaFrente
        });
    } catch (e) {
        console.error('[Rastreio] Erro em GET /pedidos/publico/:id/rastrear:', e.message);
        return res.status(500).json({ error: 'Erro ao consultar o rastreamento.' });
    }
});

// ================== FIM RASTREAMENTO AO VIVO ==================

// =====================================================================
// ENDEREÇOS SALVOS DO CLIENTE (tabela cliente_endereco)
// Usada pelo checkout do Cardápio Digital (e, na próxima etapa, WhatsApp/PDV).
// =====================================================================
const END_RAIO_METROS = 100;
const END_LIMITE_LISTA = 5;
const END_RUA_PADRAO = 'Área Rural / Estrada sem nome';

// Só dígitos, sem o 55 do país
function endTelefone(v) {
    let d = soDigitos(v).replace(/^0+/, '');
    if (d.length >= 12 && d.startsWith('55')) d = d.slice(2);
    return d.slice(0, 20);
}

// Mesmo cliente: últimos 8 dígitos iguais (ignora o 9º) e, se os dois têm DDD, o mesmo DDD
function endMesmoTelefone(a, b) {
    if (a.length < 8 || b.length < 8 || a.slice(-8) !== b.slice(-8)) return false;
    return a.length < 10 || b.length < 10 || a.slice(0, 2) === b.slice(0, 2);
}

function endLimpar(v, max) {
    return String(v ?? '')
        .replace(/[\u{10000}-\u{10FFFF}\u200D\uFE0F]/gu, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max);
}

function endDados(d = {}) {
    return {
        endereco_texto: endLimpar(d.endereco, 255),
        numero: endLimpar(d.numero, 20),
        bairro: endLimpar(d.bairro, 120),
        cidade: endLimpar(d.cidade, 120),
        uf: endLimpar(d.uf, 2).toUpperCase(),
        referencia: endLimpar(d.referencia, 255)
    };
}

// "Rua, 12, Complemento, Bairro, Cidade/UF | Ref: portão azul" -> campos separados
function endInterpretarTexto(texto) {
    const [principal, ...resto] = String(texto || '').split('|');
    const referencia = resto.join('|').replace(/^\s*ref\s*:\s*/i, '');
    const partes = principal.split(',').map(x => x.trim()).filter(Boolean);
    const d = { endereco: '', numero: '', bairro: '', cidade: '', uf: '', referencia };

    const cidadeUf = (partes[partes.length - 1] || '').match(/^(.+)\/\s*([A-Za-z]{2})$/);
    if (cidadeUf) {
        d.cidade = cidadeUf[1];
        d.uf = cidadeUf[2];
        partes.pop();
    }

    const iNum = partes.findIndex((x, i) => i > 0 && /^(\d{1,5}\s?[a-z]?|s\s*\/?\s*n)$/i.test(x));
    if (iNum > 0) {
        d.endereco = partes.slice(0, iNum).join(', ');
        d.numero = partes[iNum];
        if (partes.length > iNum + 1) d.bairro = partes[partes.length - 1];
    } else {
        d.endereco = partes.join(', ');
    }
    return d;
}

// Junta o que veio agora com o que já estava salvo: nunca troca informação por vazio,
// rua real por "Área Rural" nem número real por "S/N"
function endMesclar(antigo, novo) {
    const r = {};
    for (const campo of ['endereco_texto', 'numero', 'bairro', 'cidade', 'uf', 'referencia']) {
        const a = antigo[campo] || '';
        const n = novo[campo] || '';
        const novoPior = !n
            || (campo === 'endereco_texto' && n === END_RUA_PADRAO && a)
            || (campo === 'numero' && /^s\s*\/?\s*n$/i.test(n) && /\d/.test(a));
        r[campo] = novoPior ? a : n;
    }
    return r;
}

function endMaisProximo(lista, lat, lng) {
    let achado = null;
    let menor = END_RAIO_METROS;
    for (const e of lista) {
        const dist = haversineMetros(Number(e.latitude), Number(e.longitude), lat, lng);
        if (dist <= menor) { menor = dist; achado = e; }
    }
    return achado;
}

async function endImportarHistorico() {
    const existe = await executeQuery('SELECT id_endereco FROM cliente_endereco LIMIT 1');
    if (existe.length) return;

    const pedidos = await executeQuery(
        `SELECT p.id_estabelecimento, p.fone_cliente, p.endereco_entrega, p.rota, p.session_id, p.dt_pedido,
                e.latitude AS loja_lat, e.longitude AS loja_lng
           FROM pedido p
           LEFT JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
          WHERE p.status = 'F' AND p.fone_cliente <> '' AND p.rota LIKE '%q=%'
          ORDER BY p.dt_pedido, p.id_pedido`
    );

    const grupos = new Map(); // loja + final do telefone -> endereços
    for (const p of pedidos) {
        const c = coordsDaRota(p.rota);
        const telefone = endTelefone(p.fone_cliente);
        if (!c || telefone.length < 8) continue;
        // pino em cima da loja não é endereço de cliente
        const loja = coordsValidas(p.loja_lat, p.loja_lng);
        if (loja && haversineMetros(loja.lat, loja.lng, c.lat, c.lng) < 25) continue;

        const chave = `${p.id_estabelecimento}:${telefone.slice(-8)}`;
        if (!grupos.has(chave)) grupos.set(chave, []);
        const lista = grupos.get(chave);

        const dados = endDados(endInterpretarTexto(p.endereco_entrega));
        const sessao = String(p.session_id || '');
        const origem = sessao && !sessao.startsWith('wa-') ? 'CARDAPIO' : 'WHATSAPP';
        const igual = endMaisProximo(lista.filter(e => endMesmoTelefone(e.telefone, telefone)), c.lat, c.lng);

        if (igual) {
            Object.assign(igual, endMesclar(igual, dados), {
                latitude: c.lat, longitude: c.lng, telefone, origem,
                vezes_usado: igual.vezes_usado + 1, ultimo_uso: p.dt_pedido
            });
        } else {
            lista.push({
                id_estabelecimento: p.id_estabelecimento, telefone, ...dados,
                latitude: c.lat, longitude: c.lng, origem, vezes_usado: 1,
                ultimo_uso: p.dt_pedido, criado_em: p.dt_pedido
            });
        }
    }

    const colunas = ['id_estabelecimento', 'telefone', 'endereco_texto', 'numero', 'bairro', 'cidade', 'uf',
        'referencia', 'latitude', 'longitude', 'origem', 'vezes_usado', 'ultimo_uso', 'criado_em'];
    const linhas = [...grupos.values()].flat().map(e => colunas.map(col => e[col]));
    if (!linhas.length) return;

    // Um único INSERT: ou importa tudo, ou nada (e tenta de novo na próxima subida)
    await executeQuery(`INSERT INTO cliente_endereco (${colunas.join(', ')}) VALUES ?`, [linhas]);
    console.log(`[Endereços] ${linhas.length} endereço(s) importado(s) do histórico.`);
}

const enderecosProntos = (async () => {
    await executeQuery(`
        CREATE TABLE IF NOT EXISTS cliente_endereco (
            id_endereco INT AUTO_INCREMENT PRIMARY KEY,
            id_estabelecimento INT NOT NULL,
            telefone VARCHAR(20) NOT NULL,
            endereco_texto VARCHAR(255) NOT NULL DEFAULT '',
            numero VARCHAR(20) NOT NULL DEFAULT '',
            bairro VARCHAR(120) NOT NULL DEFAULT '',
            cidade VARCHAR(120) NOT NULL DEFAULT '',
            uf VARCHAR(2) NOT NULL DEFAULT '',
            referencia VARCHAR(255) NOT NULL DEFAULT '',
            latitude DECIMAL(10,8) NOT NULL,
            longitude DECIMAL(11,8) NOT NULL,
            origem VARCHAR(10) NOT NULL DEFAULT 'CARDAPIO',
            vezes_usado INT NOT NULL DEFAULT 1,
            ultimo_uso DATETIME NOT NULL,
            criado_em DATETIME NOT NULL,
            KEY idx_cliente_endereco_fone (id_estabelecimento, telefone)
        )`);
    await endImportarHistorico();
    return true;
})().catch(e => {
    console.error('[Endereços] Falha ao preparar a tabela:', e.message);
    return false;
});

async function endListarDoCliente(idEstab, telefone) {
    const linhas = await executeQuery(
        `SELECT id_endereco, telefone, endereco_texto, numero, bairro, cidade, uf, referencia,
                latitude, longitude, vezes_usado
           FROM cliente_endereco
          WHERE id_estabelecimento = ? AND RIGHT(telefone, 8) = ?
          ORDER BY ultimo_uso DESC, id_endereco DESC
          LIMIT 50`,
        [idEstab, telefone.slice(-8)]
    );
    return linhas.filter(e => endMesmoTelefone(e.telefone, telefone));
}

// Fila por cliente: dois pedidos simultâneos não duplicam o mesmo endereço
const endFilas = new Map();

function salvarEnderecoCliente({ idEstabelecimento, telefone, latitude, longitude, dados, origem = 'CARDAPIO' }) {
    const fone = endTelefone(telefone);
    const c = coordsValidas(latitude, longitude);
    if (!idEstabelecimento || fone.length < 8 || !c) return Promise.resolve();

    const chave = `${idEstabelecimento}:${fone.slice(-8)}`;
    const gravar = async () => {
        if (!(await enderecosProntos)) return;
        const novo = endDados(dados);
        const igual = endMaisProximo(await endListarDoCliente(idEstabelecimento, fone), c.lat, c.lng);
        const agora = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');

        if (igual) {
            const m = endMesclar(igual, novo);
            await executeQuery(
                `UPDATE cliente_endereco
                    SET telefone = ?, endereco_texto = ?, numero = ?, bairro = ?, cidade = ?, uf = ?, referencia = ?,
                        latitude = ?, longitude = ?, vezes_usado = vezes_usado + 1, ultimo_uso = ?
                  WHERE id_endereco = ?`,
                [fone, m.endereco_texto, m.numero, m.bairro, m.cidade, m.uf, m.referencia,
                    c.lat, c.lng, agora, igual.id_endereco]
            );
        } else {
            await executeQuery('INSERT INTO cliente_endereco SET ?', {
                id_estabelecimento: idEstabelecimento, telefone: fone, ...novo,
                latitude: c.lat, longitude: c.lng, origem, vezes_usado: 1,
                ultimo_uso: agora, criado_em: agora
            });
        }
    };

    const atual = (endFilas.get(chave) || Promise.resolve()).then(gravar, gravar);
    endFilas.set(chave, atual);
    const soltar = () => { if (endFilas.get(chave) === atual) endFilas.delete(chave); };
    atual.then(soltar, soltar);
    return atual;
}

// ---------- Proteção das rotas públicas ----------
// Só o telefone NÃO basta para ver o endereço de alguém. Os dados completos saem apenas para:
//   a) o aparelho que já teve pedido FINALIZADO com esse telefone (session_id), ou
//   b) quem confirmar o número da casa (rota /liberar, com poucas tentativas).
const endTentativas = new Map(); // chave -> [timestamps]

function endExcedeu(chave, limite, janelaMs) {
    const agora = Date.now();
    if (endTentativas.size > 5000) {
        for (const [k, v] of endTentativas) {
            if (agora - v[v.length - 1] > 3600000) endTentativas.delete(k);
        }
    }
    const lista = (endTentativas.get(chave) || []).filter(t => agora - t < janelaMs);
    if (lista.length >= limite) return true;
    lista.push(agora);
    endTentativas.set(chave, lista);
    return false;
}

function endIp(req) {
    return String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
}

async function endIdEstabelecimento(slug) {
    const r = await executeQuery(
        'SELECT id_estabelecimento FROM estabelecimento WHERE LOWER(TRIM(slug)) = ? LIMIT 1',
        [normalizarSlug(slug)]
    );
    return r.length ? r[0].id_estabelecimento : null;
}

async function endAparelhoConfiavel(idEstab, telefone, sessionId) {
    const sessao = String(sessionId || '').trim();
    if (sessao.length < 16 || sessao.length > 80 || sessao.startsWith('wa-')) return false;
    const r = await executeQuery(
        `SELECT fone_cliente FROM pedido
          WHERE id_estabelecimento = ? AND session_id = ? AND status = 'F'
          ORDER BY id_pedido DESC LIMIT 20`,
        [idEstab, sessao]
    );
    return r.some(p => endMesmoTelefone(endTelefone(p.fone_cliente), telefone));
}

function endCompleto(e) {
    return {
        id_endereco: e.id_endereco,
        protegido: false,
        endereco: e.endereco_texto,
        numero: e.numero,
        bairro: e.bairro,
        cidade: e.cidade,
        uf: e.uf,
        referencia: e.referencia,
        latitude: Number(e.latitude),
        longitude: Number(e.longitude)
    };
}

// Sem número, sem complemento, sem referência e sem coordenadas
function endMascarado(e) {
    const rua = String(e.endereco_texto || '').replace(/\d+/g, '').split(',')[0].trim();
    return {
        id_endereco: e.id_endereco,
        protegido: true,
        endereco: `${rua.slice(0, 8)}•••••`,
        bairro: e.bairro
    };
}

app.get('/cardapio_digital/:slug/enderecos-cliente', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const telefone = endTelefone(req.query.fone);
        if (telefone.length < 10 || telefone.length > 11) {
            return res.status(400).json({ error: 'Informe o telefone com DDD.' });
        }
        if (endExcedeu(`ip:${endIp(req)}`, 20, 10 * 60000) || endExcedeu(`fone:${telefone.slice(-8)}`, 30, 3600000)) {
            return res.status(429).json({ error: 'Muitas consultas. Aguarde alguns minutos.' });
        }

        const idEstab = await endIdEstabelecimento(req.params.slug);
        if (!idEstab || !(await enderecosProntos)) return res.json([]);

        const lista = await endListarDoCliente(idEstab, telefone);
        if (!lista.length) return res.json([]);

        if (await endAparelhoConfiavel(idEstab, telefone, req.query.session_id)) {
            return res.json(lista.slice(0, END_LIMITE_LISTA).map(endCompleto));
        }
        // aparelho desconhecido: só os que dá para confirmar pelo número da casa
        return res.json(lista.filter(e => /\d/.test(e.numero)).slice(0, END_LIMITE_LISTA).map(endMascarado));
    } catch (e) {
        console.error('[Endereços] Erro ao listar:', e.message);
        return res.status(500).json({ error: 'Não foi possível carregar os endereços.' });
    }
});

app.post('/cardapio_digital/:slug/enderecos-cliente/liberar', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const telefone = endTelefone(req.body.fone);
        const id = parseInt(req.body.id_endereco, 10);
        const numero = soDigitos(req.body.numero).slice(0, 6);
        if (telefone.length < 10 || telefone.length > 11 || !id || !numero) {
            return res.status(400).json({ error: 'Informe o número da casa.' });
        }
        if (endExcedeu(`lib-ip:${endIp(req)}`, 10, 3600000) || endExcedeu(`lib-fone:${telefone.slice(-8)}`, 5, 3600000)) {
            return res.status(429).json({ error: 'Muitas tentativas. Use "outro endereço" para informar o local.' });
        }

        const idEstab = await endIdEstabelecimento(req.params.slug);
        const lista = idEstab ? await endListarDoCliente(idEstab, telefone) : [];
        const e = lista.find(x => x.id_endereco === id);
        if (!e || soDigitos(e.numero) !== numero) {
            return res.status(403).json({ error: 'O número não confere com este endereço.' });
        }
        return res.json(endCompleto(e));
    } catch (e) {
        console.error('[Endereços] Erro ao liberar:', e.message);
        return res.status(500).json({ error: 'Não foi possível confirmar agora.' });
    }
});
// ================== FIM ENDEREÇOS SALVOS ==================

// ===================================================================================
// CONFIRMAÇÃO DE ENDEREÇO PELO WHATSAPP (disparada pela Sacola do PDV)
// ===================================================================================
const SOL_VALIDADE_SEG = 120;
const SOL_URL = (t) => `https://cardapio-cliente.vercel.app/localizacao?t=${t}`;

const solTabela = (async () => {
    await executeQuery(`
        CREATE TABLE IF NOT EXISTS whatsapp_endereco_solicitacao (
            id INT AUTO_INCREMENT PRIMARY KEY,
            token VARCHAR(40) NOT NULL UNIQUE,
            id_estabelecimento INT NOT NULL,
            telefone VARCHAR(25) NOT NULL,
            status VARCHAR(12) NOT NULL DEFAULT 'PENDENTE',
            endereco_completo VARCHAR(700) NULL,
            vl_entrega DECIMAL(10,2) NULL,
            latitude DECIMAL(10,8) NULL,
            longitude DECIMAL(11,8) NULL,
            rota VARCHAR(255) NULL,
            criado_em DATETIME NOT NULL,
            expira_em DATETIME NOT NULL
        )`);
    return true;
})().catch(e => {
    console.error('[Solicitação de endereço] Falha ao preparar a tabela:', e.message);
    return false;
});

// "Rua, 12, Bairro, Cidade/UF | Ref: ..." (mesmo formato que endInterpretarTexto entende)
function solEnderecoTexto(d) {
    const cidade = d.cidade ? (d.uf ? `${d.cidade}/${d.uf}` : d.cidade) : '';
    const base = [d.endereco_texto, d.numero, d.bairro, cidade].filter(Boolean).join(', ');
    return d.referencia ? `${base} | Ref: ${d.referencia}` : base;
}

// Taxa pela mesma regra do cardápio (motorista_rota_zona). null = não deu para calcular.
async function solTaxa(slug, lat, lng) {
    try {
        return (await calcularFretePorSlug(slug, Number(lat), Number(lng))).valor;
    } catch (e) {
        console.warn('[Solicitação de endereço] Frete não calculado:', e.message);
        return null;
    }
}

async function solBuscar(tokenSol) {
    if (!(await solTabela)) throw new Error('Tabela de solicitações indisponível.');
    const r = await executeQuery(
        `SELECT s.*, TIMESTAMPDIFF(SECOND, NOW(), s.expira_em) AS segundos, e.nome AS loja, e.slug
           FROM whatsapp_endereco_solicitacao s
           INNER JOIN estabelecimento e ON e.id_estabelecimento = s.id_estabelecimento
          WHERE s.token = ? LIMIT 1`,
        [String(tokenSol || '').slice(0, 40)]);
    return r[0] || null;
}

const solStatus = (s) => (s.status === 'CONFIRMADO' ? 'CONFIRMADO' : (Number(s.segundos) > 0 ? 'PENDENTE' : 'EXPIRADO'));

app.post('/whatsapp/solicitar-endereco', token.ValidateJWT, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const idEstab = req.id_estabelecimento;
        const fone = waNormalizarTelefone(req.body.telefone);
        const foneDb = endTelefone(req.body.telefone);
        if (!waTelefoneValido(fone) || foneDb.length < 10) {
            return res.status(400).json({ error: 'Informe o telefone com DDD.' });
        }
        if (!(await solTabela)) return res.status(503).json({ error: 'Serviço de endereço indisponível.' });

        const est = await executeQuery('SELECT nome, slug FROM estabelecimento WHERE id_estabelecimento = ?', [idEstab]);
        if (!est.length) return res.status(404).json({ error: 'Estabelecimento não encontrado.' });

        const tokenSol = crypto.randomBytes(16).toString('hex');
        await executeQuery(
            `INSERT INTO whatsapp_endereco_solicitacao (token, id_estabelecimento, telefone, status, criado_em, expira_em)
             VALUES (?, ?, ?, 'PENDENTE', NOW(), NOW() + INTERVAL ? SECOND)`,
            [tokenSol, idEstab, foneDb, SOL_VALIDADE_SEG]);

        const salvos = (await enderecosProntos)
            ? (await endListarDoCliente(idEstab, foneDb)).slice(0, END_LIMITE_LISTA)
            : [];

        const conectado = !!waSessaoConectada(idEstab);
        const nome = endLimpar(req.body.nome_cliente, 60).split(' ')[0];
        const texto = [
            `Olá${nome ? ', ' + nome : ''}! 👋 Aqui é da *${est[0].nome || 'nossa lanchonete'}*.`,
            salvos.length
                ? 'Toque no link para confirmar o endereço salvo com 1 clique ou escolher outro local:'
                : 'Toque no link e confirme a sua localização atual para a entrega:',
            SOL_URL(tokenSol),
            '⏱️ O link vale por 2 minutos.'
        ].join('\n');
        // sem await: o PDV recebe a resposta na hora
        if (conectado) waEnviarTexto(idEstab, fone, texto).catch(e => console.error('[Solicitação de endereço]', e.message));

        const anteriores = await Promise.all(salvos.map(async (e) => ({
            ...endCompleto(e),
            endereco_completo: solEnderecoTexto(e),
            vl_entrega: await solTaxa(est[0].slug, e.latitude, e.longitude),
            rota: `https://www.google.com/maps?q=${Number(e.latitude)},${Number(e.longitude)}`
        })));

        return res.json({
            token: tokenSol,
            expira_segundos: SOL_VALIDADE_SEG,
            enderecos_anteriores: anteriores,
            whatsapp_conectado: conectado
        });
    } catch (e) {
        console.error('[Solicitação de endereço] Erro ao criar:', e.message);
        return res.status(500).json({ error: 'Não foi possível solicitar o endereço.' });
    }
});

app.get('/whatsapp/solicitar-endereco/:token', token.ValidateJWT, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const s = await solBuscar(req.params.token);
        if (!s || Number(s.id_estabelecimento) !== Number(req.id_estabelecimento)) {
            return res.status(404).json({ error: 'Solicitação não encontrada.' });
        }
        const num2 = (v) => (v === null ? null : Number(v));
        return res.json({
            status: solStatus(s),
            endereco_completo: s.endereco_completo,
            vl_entrega: num2(s.vl_entrega),
            rota: s.rota,
            latitude: num2(s.latitude),
            longitude: num2(s.longitude)
        });
    } catch (e) {
        console.error('[Solicitação de endereço] Erro no polling:', e.message);
        return res.status(500).json({ error: 'Não foi possível consultar.' });
    }
});

app.get('/publico/endereco-solicitacao/:token', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        if (endExcedeu(`sol-ver:${endIp(req)}`, 30, 10 * 60000)) {
            return res.status(429).json({ error: 'Muitas consultas. Aguarde alguns minutos.' });
        }
        const s = await solBuscar(req.params.token);
        if (!s) return res.status(404).json({ error: 'Link inválido.' });

        const status = solStatus(s);
        const salvos = status === 'PENDENTE' && (await enderecosProntos)
            ? (await endListarDoCliente(s.id_estabelecimento, s.telefone)).slice(0, END_LIMITE_LISTA)
            : [];
        return res.json({
            loja: s.loja,
            slug: s.slug,
            status,
            expira_segundos: Math.max(0, Number(s.segundos)),
            enderecos_salvos: salvos.map(endCompleto)
        });
    } catch (e) {
        console.error('[Solicitação de endereço] Erro ao abrir o link:', e.message);
        return res.status(500).json({ error: 'Não foi possível abrir o link.' });
    }
});

async function solResolverEnderecoPorCoords(idEstab, lat, lng) {
    try {
        const r = await axios.get(NOMINATIM_REVERSE_URL, {
            params: { format: "jsonv2", lat, lon: lng, addressdetails: 1, "accept-language": "pt-BR" },
            headers: { "User-Agent": "99Burger-WhatsAppLoc/1.0" },
            timeout: 3500
        });
        const a = r.data && r.data.address;
        if (a) {
            const rua = a.road || a.pedestrian || a.path || a.hamlet || "";
            const numero = a.house_number || "";
            const bairro = a.suburb || a.neighbourhood || a.village || a.district || "";
            const cidade = a.city || a.town || a.municipality || "";
            const iso = String(a["ISO3166-2-lvl4"] || "");
            const uf = iso.startsWith("BR-") ? iso.slice(3) : "";
            if (rua || bairro || cidade) {
                return { endereco: rua, numero, bairro, cidade, uf, referencia: "" };
            }
        }
    } catch (e) {
        console.warn("[Solicitação de endereço] Reverse geocode falhou, usando zona:", e.message);
    }

    // Fallback: zona mais próxima na motorista_rota_zona
    try {
        const zonas = await executeQuery(
            `SELECT z.nome_zona
               FROM motorista_rota_zona z
               INNER JOIN motorista m ON m.id_motorista = z.id_motorista
              WHERE m.id_estabelecimento = ? AND z.ativo = 1
                AND z.nome_zona IS NOT NULL AND TRIM(z.nome_zona) <> ''
              ORDER BY (POW(z.latitude - ?, 2) + POW(z.longitude - ?, 2)) ASC
              LIMIT 1`,
            [idEstab, lat, lng]
        );
        if (zonas.length) {
            return { endereco: zonas[0].nome_zona, numero: "", bairro: "", cidade: "", uf: "", referencia: "" };
        }
    } catch (_) {}

    return null;
}


app.post('/publico/endereco-solicitacao/:token/confirmar', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const erro = (status, msg) => res.status(status).json({ error: msg });
    try {
        if (endExcedeu(`sol-conf:${endIp(req)}`, 10, 10 * 60000)) {
            return erro(429, 'Muitas tentativas. Aguarde alguns minutos.');
        }
        const s = await solBuscar(req.params.token);
        if (!s) return erro(404, 'Link inválido.');
        if (solStatus(s) === 'EXPIRADO') return erro(410, 'Este link expirou. Peça um novo para a atendente.');
        if (solStatus(s) === 'CONFIRMADO') return erro(409, 'Este endereço já foi confirmado.');

        const body = req.body || {};
        let dados, coords;
        if (body.id_endereco) {
            const salvo = (await endListarDoCliente(s.id_estabelecimento, s.telefone))
                .find(e => e.id_endereco === Number(body.id_endereco));
            if (!salvo) return erro(404, 'Endereço não encontrado.');
            dados = { ...salvo, endereco: salvo.endereco_texto };
            coords = coordsValidas(salvo.latitude, salvo.longitude);
        } else {
            dados = { ...body, endereco: body.endereco_texto };
            coords = coordsValidas(body.latitude, body.longitude);
        }
        if (!coords) return erro(400, 'Marque a localização no mapa.');

        const taxa = await solTaxa(s.slug, coords.lat, coords.lng);
        if (taxa === null) return erro(422, 'Não foi possível calcular a entrega para este local.');

        let limpo = endDados(dados);
        if (!limpo.endereco_texto) {
            const resolvido = await solResolverEnderecoPorCoords(s.id_estabelecimento, coords.lat, coords.lng);
            if (resolvido) {
                dados = { ...dados, ...resolvido };
                limpo = endDados(dados);
            }
        }
        const completo = solEnderecoTexto(limpo) || 'Localização marcada no mapa';
        const rota = `https://www.google.com/maps?q=${coords.lat},${coords.lng}`;

        // atômico: clique duplo ou link vencido não confirmam de novo
        const upd = await executeQuery(
            `UPDATE whatsapp_endereco_solicitacao
                SET status = 'CONFIRMADO', endereco_completo = ?, vl_entrega = ?, latitude = ?, longitude = ?, rota = ?
              WHERE id = ? AND status = 'PENDENTE' AND expira_em > NOW()`,
            [completo, taxa, coords.lat, coords.lng, rota, s.id]);
        if (!upd.affectedRows) return erro(409, 'Este link já foi usado ou expirou.');

        await salvarEnderecoCliente({
            idEstabelecimento: s.id_estabelecimento, telefone: s.telefone,
            latitude: coords.lat, longitude: coords.lng, dados, origem: 'WHATSAPP'
        }).catch(e => console.error('[Endereços] Falha ao salvar:', e.message));

        waEnviarTexto(s.id_estabelecimento, waNormalizarTelefone(s.telefone),
            `✅ Endereço confirmado!\n${completo}\nTaxa de entrega: R$ ${Number(taxa).toFixed(2).replace('.', ',')}`)
            .catch(e => console.error('[Solicitação de endereço]', e.message));

        // Pedido já finalizado sem pino: grava a localização nele
        try {
            const semPino = await executeQuery(
                `SELECT id_pedido, fone_cliente FROM pedido
                  WHERE id_estabelecimento = ? AND status IN ('A','P','E') AND vl_entrega > 0
                    AND (rota IS NULL OR rota = '') AND dt_pedido >= ?
                  ORDER BY id_pedido DESC`,
                [s.id_estabelecimento, waBrasiliaTexto(-2 * 60 * 60 * 1000)]);
            const alvo = semPino.find(p => endMesmoTelefone(endTelefone(p.fone_cliente), s.telefone));
            if (alvo) {
                await executeQuery('UPDATE pedido SET rota = ? WHERE id_pedido = ?', [rota, alvo.id_pedido]);
                await waEnviarRastreioAposConfirmar(alvo.id_pedido);
            }
        } catch (e) {
            console.error('[Solicitação de endereço] Falha ao atualizar o pedido:', e.message);
        }

        return res.json({ status: 'CONFIRMADO', endereco_completo: completo, vl_entrega: taxa, rota });
    } catch (e) {
        console.error('[Solicitação de endereço] Erro ao confirmar:', e.message);
        return erro(500, 'Não foi possível confirmar agora.');
    }
});
// ================== FIM CONFIRMAÇÃO DE ENDEREÇO ==================

// Varredura automática a cada 15s: confirma no Mercado Pago qualquer Pix pendente das últimas 3h
let varreduraPixEmExecucao = false;
async function varrerPixPendentesAutomatico() {
    if (varreduraPixEmExecucao) return;
    varreduraPixEmExecucao = true;
    try {
        const pendentes = await executeQuery(
            `SELECT id_pedido, mp_payment_id
               FROM pedido
              WHERE mp_payment_id IS NOT NULL
                AND COALESCE(mp_status, '') = 'pending'
                AND status <> 'C'
                AND dt_pedido >= ?
              ORDER BY id_pedido DESC
              LIMIT 50`,
            [waBrasiliaTexto(-3 * 60 * 60 * 1000)] // dt_pedido é gravado em horário de Brasília (UTC-3)
        );
        for (const p of pendentes) {
            try {
                const r = await confirmarPixEGerarNotificacao(String(p.mp_payment_id));
                if (r.pago) {
                    console.log(`✅ [PIX Auto] Pedido #${p.id_pedido} confirmado automaticamente!`);
                }
            } catch (e) {
                console.warn(`[PIX Auto] Falha ao conferir pedido #${p.id_pedido}:`, e.message);
            }
        }
    } catch (e) {
        console.error("[PIX Auto] Erro na varredura:", e.message);
    } finally {
        varreduraPixEmExecucao = false;
    }
}
setInterval(varrerPixPendentesAutomatico, 15 * 1000);
setTimeout(varrerPixPendentesAutomatico, 10 * 1000);

const port = process.env.PORT || 3000;
// ================== AVALIAÇÕES NO DASHBOARD (últimos 20 dias) ==================
// Avaliações das últimas 24h para o aviso ao atendente no PDV
app.get('/avaliacoes/pdv', token.ValidateJWT, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const linhas = await executeQuery(
            `SELECT id_avaliacao, id_pedido, nome_cliente, telefone, estrelas, comentario
               FROM pedido_avaliacao
              WHERE id_estabelecimento = ? AND criado_em >= ?
              ORDER BY id_avaliacao DESC LIMIT 20`,
            [req.id_estabelecimento, waBrasiliaTexto(-24 * 60 * 60 * 1000)]);
        return res.json(linhas);
    } catch (e) {
        console.error('[Avaliação] PDV:', e.message);
        return res.status(500).json({ error: 'Erro ao listar avaliações.' });
    }
});

app.get('/dashboard/avaliacoes', token.ValidateJWT, async (req, res) => {
    const idEstab = req.id_estabelecimento;
    try {
        // Atendente não vê. Responde 200 (e não 403) porque o front desloga em 401/403.
        const [u] = await executeQuery('SELECT funcao FROM usuario WHERE id_usuario = ? LIMIT 1', [req.id_usuario]);
        if (!u || String(u.funcao || '').trim().toLowerCase() === 'atendente') {
            return res.json({ permitido: false });
        }

        // criado_em é gravado em horário de Brasília, por isso não usamos NOW() do banco
        const desde = waBrasiliaTexto(-20 * 24 * 60 * 60 * 1000);

        const [r] = await executeQuery(
            `SELECT COUNT(*) AS total, ROUND(AVG(estrelas), 2) AS media, SUM(estrelas <= 3) AS alerta
               FROM pedido_avaliacao
              WHERE id_estabelecimento = ? AND criado_em >= ?`, [idEstab, desde]);

        const comentarios = await executeQuery(
            `SELECT a.id_avaliacao, a.id_pedido, a.nome_cliente, a.telefone, a.estrelas, a.comentario,
                    a.origem, DATE_FORMAT(a.criado_em, '%d/%m %H:%i') AS criado_em,
                    p.vl_total, p.local_consumo, u.nome AS nome_entregador
               FROM pedido_avaliacao a
               LEFT JOIN pedido p ON p.id_pedido = a.id_pedido AND p.id_estabelecimento = a.id_estabelecimento
               LEFT JOIN motorista m ON m.id_motorista = p.id_motorista
               LEFT JOIN usuario u ON u.id_usuario = m.id_usuario
              WHERE a.id_estabelecimento = ? AND a.criado_em >= ?
                AND a.comentario IS NOT NULL AND TRIM(a.comentario) <> ''
              ORDER BY a.criado_em DESC, a.id_avaliacao DESC`, [idEstab, desde]);

        return res.json({
            permitido: true,
            resumo: {
                total_avaliacoes: Number(r.total) || 0,
                media_estrelas: Number(r.media) || 0,
                qtd_alerta: Number(r.alerta) || 0
            },
            comentarios
        });
    } catch (err) {
        console.error('[Dashboard Avaliações]', err);
        return res.status(500).json({ error: 'Erro ao buscar avaliações.' });
    }
});

// ================== AVALIAÇÃO DE PEDIDOS ==================
const AVAL_SEGREDO = process.env.AVALIACAO_SECRET || process.env.MP_ACCESS_TOKEN;
const AVAL_PRAZO_LINK_MS = 7 * 24 * 60 * 60 * 1000;     // prazo para avaliar pelo link
const AVAL_PRAZO_ZAP_MS = 12 * 60 * 60 * 1000;          // prazo para responder a nota no WhatsApp

if (!AVAL_SEGREDO) console.warn('[Avaliação] Configure AVALIACAO_SECRET: sem ele o link não valida.');

// Assinatura do link: impede avaliar o pedido dos outros só trocando o número
function avalAssinatura(idPedido) {
    if (!AVAL_SEGREDO) return '';
    return require('crypto').createHmac('sha256', AVAL_SEGREDO)
        .update(`avaliacao:${Number(idPedido)}`).digest('hex').slice(0, 16);
}
const avalLink = (idPedido) => `${RASTREIO_URL_BASE}/${idPedido}?a=${avalAssinatura(idPedido)}`;

// Grava a nota. A UNIQUE KEY em id_pedido garante uma avaliação por pedido.
async function avalGravar(p, estrelas, comentario, origem) {
    try {
        await executeQuery(
            `INSERT INTO pedido_avaliacao
                (id_estabelecimento, id_pedido, telefone, nome_cliente, estrelas, comentario, origem, visivel_cardapio, criado_em)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [p.id_estabelecimento, p.id_pedido,
             waNormalizarTelefone(p.fone_cliente).slice(0, 25) || null,
             String(p.nome_cliente || '').trim().slice(0, 120) || null,
             estrelas, String(comentario || '').trim().slice(0, 1000) || null,
             origem, estrelas >= 4 ? 1 : 0, waBrasiliaTexto()]);
        return true;
    } catch (e) {
        if (e.code === 'ER_DUP_ENTRY') return false;
        throw e;
    }
}

async function avalBuscarPedido(idPedido) {
    const [p] = await executeQuery(
        `SELECT p.id_pedido, p.id_estabelecimento, p.status, p.session_id, p.fone_cliente, p.nome_cliente,
                (p.dt_pedido >= ?) AS no_prazo, e.nome AS estabelecimento, e.slug
           FROM pedido p
           INNER JOIN estabelecimento e ON e.id_estabelecimento = p.id_estabelecimento
          WHERE p.id_pedido = ? LIMIT 1`,
        [waBrasiliaTexto(-AVAL_PRAZO_LINK_MS), idPedido]);
    return p || null;
}

// Vale a assinatura do link OU o session_id do aparelho que fez o pedido
function avalAutorizado(p, assinatura, sessionId) {
    const esperada = avalAssinatura(p.id_pedido);
    if (esperada && assinatura === esperada) return true;
    const s = String(p.session_id || '');
    return !!s && !s.startsWith('wa-') && s === sessionId;
}

// Situação da avaliação (tela de rastreio/conclusão)
app.get('/pedidos/publico/:id/avaliacao', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const p = await avalBuscarPedido(parseInt(req.params.id, 10) || 0);
        if (!p || !avalAutorizado(p, String(req.query.a || ''), String(req.query.session_id || ''))) {
            return res.status(404).json({ error: 'Pedido não encontrado.' });
        }
        const [a] = await executeQuery(
            'SELECT estrelas, comentario FROM pedido_avaliacao WHERE id_pedido = ? LIMIT 1', [p.id_pedido]);
        return res.json({
            id_pedido: p.id_pedido,
            estabelecimento: p.estabelecimento,
            slug: p.slug,
            pode_avaliar: !a && p.status === 'F' && !!Number(p.no_prazo),
            avaliacao: a || null
        });
    } catch (e) {
        console.error('[Avaliação] GET:', e.message);
        return res.status(500).json({ error: 'Erro ao consultar a avaliação.' });
    }
});

// Envio da nota pelo cardápio digital
app.post('/pedidos/publico/:id/avaliacao', async (req, res) => {
    try {
        if (endExcedeu(`aval:${endIp(req)}`, 20, 10 * 60 * 1000)) {
            return res.status(429).json({ error: 'Muitas tentativas. Aguarde alguns minutos.' });
        }
        const { estrelas, comentario, a, session_id } = req.body || {};
        const nota = Number(estrelas);
        if (!Number.isInteger(nota) || nota < 1 || nota > 5) {
            return res.status(400).json({ error: 'Escolha de 1 a 5 estrelas.' });
        }
        const p = await avalBuscarPedido(parseInt(req.params.id, 10) || 0);
        if (!p || !avalAutorizado(p, String(a || ''), String(session_id || ''))) {
            return res.status(404).json({ error: 'Pedido não encontrado.' });
        }
        if (p.status !== 'F') return res.status(409).json({ error: 'Você poderá avaliar após a entrega.' });
        if (!Number(p.no_prazo)) return res.status(409).json({ error: 'O prazo para avaliar terminou.' });
        if (!await avalGravar(p, nota, comentario, 'DIGITAL')) {
            return res.status(409).json({ error: 'Este pedido já foi avaliado.' });
        }
        return res.json({ sucesso: true });
    } catch (e) {
        console.error('[Avaliação] POST:', e.message);
        return res.status(500).json({ error: 'Erro ao salvar a avaliação.' });
    }
});

// Topo do cardápio: média de TODAS as notas + elogios (4 e 5) com comentário
app.get('/cardapio_digital/:slug/avaliacoes', async (req, res) => {
    try {
        const idEstab = await endIdEstabelecimento(req.params.slug);
        if (!idEstab) return res.status(404).json({ error: 'Estabelecimento não encontrado.' });

        const [r] = await executeQuery(
            'SELECT COUNT(*) AS total, AVG(estrelas) AS media FROM pedido_avaliacao WHERE id_estabelecimento = ?', [idEstab]);
        const elogios = await executeQuery(
            `SELECT nome_cliente, estrelas, comentario, DATE_FORMAT(criado_em, '%d/%m/%Y') AS data
               FROM pedido_avaliacao
              WHERE id_estabelecimento = ? AND visivel_cardapio = 1 AND estrelas >= 4
                AND comentario IS NOT NULL AND comentario <> ''
              ORDER BY criado_em DESC LIMIT 10`, [idEstab]);

        return res.json({
            total: Number(r.total),
            media: r.total ? Number(Number(r.media).toFixed(1)) : null,
            elogios: elogios.map(e => {
                const primeiro = String(e.nome_cliente || '').trim().split(/\s+/)[0];
                return {
                    nome: primeiro && primeiro !== '-' ? primeiro : 'Cliente',
                    estrelas: e.estrelas, comentario: e.comentario, data: e.data
                };
            })
        });
    } catch (e) {
        console.error('[Avaliação] resumo:', e.message);
        return res.status(500).json({ error: 'Erro ao consultar as avaliações.' });
    }
});

// "5", "nota 4", "5 estrelas", "3 - demorou", "5 muito bom", "⭐⭐⭐⭐⭐"
// Não pega "2 x-salada": texto depois do número exige pontuação, "estrelas" ou palavra de opinião
function avalInterpretar(texto) {
    const t = String(texto || '').trim();
    const emojis = t.match(/^((?:⭐\uFE0F?\s*){1,5})(?!\s*⭐)([\s\S]*)$/u);
    if (emojis) return { nota: (emojis[1].match(/⭐/g) || []).length, comentario: emojis[2].trim() };
    const m = t.match(/^(?:nota\s*)?([1-5])(?!\d)\s*([\s\S]*)$/i);
    if (!m) return null;
    let resto = m[2].trim();
    const marcador = /^(estrelas?\b|⭐(\uFE0F)?|[-–,.!:;])+\s*/i;
    const opiniao = /^(muito|[óo]tim|top|bom|boa|excelente|show|perfeit|adorei|amei|gostei|tudo|ruim|p[ée]ssim|demor)/i;
    if (resto && !marcador.test(resto) && !opiniao.test(resto)) return null;
    resto = resto.replace(marcador, '').trim();
    return { nota: Number(m[1]), comentario: resto };
}

// Trata resposta de avaliação no WhatsApp. true = mensagem consumida
async function avalTratarWhatsApp(idEstab, sock, jid, telefone, texto) {
    const fones = waVariantesBR(waNormalizarTelefone(telefone));
    const resposta = avalInterpretar(texto);

    // Último pedido do cliente: se ele já abriu outro, "2" não é nota
    const pedidos = await executeQuery(
        `SELECT id_pedido, id_estabelecimento, status, fone_cliente, nome_cliente FROM pedido
          WHERE id_estabelecimento = ? AND status <> 'C' AND dt_pedido >= ? AND ${SQL_FONE8}
          ORDER BY id_pedido DESC LIMIT 5`,
        [idEstab, waBrasiliaTexto(-AVAL_PRAZO_ZAP_MS), fones[0].slice(-8)]);
    const p = pedidos.find(x => fones.includes(waNormalizarTelefone(x.fone_cliente)));
    if (!p || p.status !== 'F') return false;

    const [a] = await executeQuery(
        `SELECT id_avaliacao, comentario, origem, (criado_em >= ?) AS agora_pouco
           FROM pedido_avaliacao WHERE id_pedido = ? LIMIT 1`,
        [waBrasiliaTexto(-5 * 60 * 1000), p.id_pedido]);

    if (!a) {
        if (!resposta) return false;
        if (!await avalGravar(p, resposta.nota, resposta.comentario, 'WHATSAPP')) return true;
        const agradece = resposta.nota >= 4 ? 'Obrigado pela avaliação! ❤️' : 'Obrigado por avisar, vamos melhorar. 🙏';
        await sock.sendMessage(jid, {
            text: `${agradece}${resposta.comentario ? '' : '\nSe quiser, mande agora um comentário ou sugestão.'}`
        });
        return true;
    }

    // Comentário enviado logo depois da nota (ignora perguntas e novos pedidos)
    const t = String(texto || '').trim();
    if (a.origem === 'WHATSAPP' && !a.comentario && Number(a.agora_pouco) && !resposta && t.length >= 3
        && !/\?|quero|pedir|card[áa]pio|manda|entrega|pix/i.test(t)) {
        await executeQuery('UPDATE pedido_avaliacao SET comentario = ? WHERE id_avaliacao = ?',
            [t.slice(0, 1000), a.id_avaliacao]);
        await sock.sendMessage(jid, { text: 'Anotado, obrigado! 😊' });
        return true;
    }
    return false;
}
// ================== FIM AVALIAÇÃO ==================

app.listen(port, () => {
    console.log(`API 99Burger rodando na porta ${port}`);
});

//novocomit backend motoboy gps
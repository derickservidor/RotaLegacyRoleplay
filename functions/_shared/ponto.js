// Bate-ponto: o portal lê o canal de logs do bot de ponto do Discord (ex.: Nyox Bate-Ponto) e mostra
// quem está em serviço, as horas da semana e o log. O bot de ponto continua sendo a fonte; o portal só lê.
import { clean, fail, json, publicMessage } from "./http.js";
import { requireStaff } from "./auth.js";
import { db } from "./police-access.js";
import { discordApi, discordConfigured, loadMapping, parseNick } from "./discord.js";
import { identitiesFor } from "./identity.js";

const PAGE = 100, MAX_PAGES = 10, BACKFILL_DAYS = 8, READ_DAYS = 8, LOG_SIZE = 100;
const STALE_MS = 24 * 3600 * 1000; // ponto aberto há mais de 24 h sem fechamento lido: não conta como em serviço
const NO_ACCESS = "O bot ROTA Portal não tem acesso ao canal de logs do ponto: dê a ele Ver canal e Ler histórico de mensagens.";
const BLANK = "As mensagens do bot de ponto chegaram vazias: ligue o Message Content Intent do bot ROTA Portal (portal do Discord → Bot).";

// "1 hora, 34 minutos, 35 segundos" → 5675; "9 segundos" → 9; sem número → null.
export function parseDuration(text) {
  let total = 0, found = false;
  for (const m of String(text || "").toLowerCase().matchAll(/(\d+)\s*(dias?|horas?|minutos?|min|segundos?|[dhms])(?![a-zà-ú])/g)) {
    const u = m[2], n = Number(m[1]);
    total += n * (u.startsWith("d") ? 86400 : u.startsWith("h") ? 3600 : u.startsWith("m") ? 60 : 1);
    found = true;
  }
  return found ? total : null;
}

export function classifyAction(text) {
  const t = String(text || "").toLowerCase();
  if (/fech|encerr|finaliz|termin/.test(t)) return "fim";
  if (/paus/.test(t)) return "pausa";
  if (/retorn|reabr|retom|volt/.test(t)) return "retorno";
  if (/inici|abri/.test(t)) return "inicio";
  return "outro";
}

const plain = (text) => String(text || "").replace(/[*_~`|]/g, "").replace(/\s+/g, " ").trim();

// Uma mensagem do canal de logs → um registro (ou null se não for log de ponto).
export function parsePontoMessage(msg) {
  for (const embed of (msg && msg.embeds) || []) {
    const fields = embed.fields || [];
    const field = (re) => String((fields.find((f) => re.test(String(f.name || ""))) || {}).value || "");
    const actionText = field(/a[çc][ãa]o/i);
    if (!actionText) continue;
    const footer = String((embed.footer && embed.footer.text) || "");
    const discordId = (field(/usu[áa]rio/i).match(/<@!?(\d{5,25})>/) || footer.match(/\((\d{5,25})\)/) || [])[1];
    if (!discordId) continue;
    const durationText = field(/tempo/i), voice = field(/canal/i);
    const when = new Date(embed.timestamp || msg.timestamp);
    if (isNaN(when.getTime())) continue;
    return {
      message_id: String(msg.id), discord_id: discordId,
      author_name: clean(plain(embed.author && embed.author.name), 100),
      action: classifyAction(actionText), action_text: clean(plain(actionText), 200),
      absence: /aus[êe]ncia/i.test(actionText),
      duration_seconds: durationText ? parseDuration(durationText) : null,
      voice_channel_id: (voice.match(/<#(\d{5,25})>/) || [])[1] || "",
      voice_channel_name: /<#\d+>/.test(voice) ? "" : clean(plain(voice), 100),
      happened_at: when.toISOString()
    };
  }
  return null;
}

const byId = (a, b) => { const x = BigInt(a.id), y = BigInt(b.id); return x < y ? -1 : x > y ? 1 : 0; };

async function readMessages(env, channelId, lastId) {
  const list = [];
  const page = (params) => discordApi(env, "/channels/" + channelId + "/messages?limit=" + PAGE + params);
  if (lastId) {
    let after = lastId;
    for (let i = 0; i < MAX_PAGES; i++) {
      const batch = await page("&after=" + after);
      if (!batch || !batch.length) break;
      list.push(...batch);
      after = batch.slice().sort(byId).pop().id;
      if (batch.length < PAGE) break;
    }
  } else {
    // Primeira leitura do canal: busca os últimos dias, para as horas da semana já virem completas.
    const since = Date.now() - BACKFILL_DAYS * 86400000;
    let before = "";
    for (let i = 0; i < MAX_PAGES; i++) {
      const batch = await page(before ? "&before=" + before : "");
      if (!batch || !batch.length) break;
      list.push(...batch);
      const oldest = batch.slice().sort(byId)[0];
      before = oldest.id;
      if (batch.length < PAGE || new Date(oldest.timestamp).getTime() < since) break;
    }
  }
  const seen = new Set();
  return list.filter((m) => !seen.has(m.id) && seen.add(m.id)).sort(byId);
}

// Lê as mensagens novas do canal de logs e grava os registros. Roda a cada minuto (Worker de agendamento).
export async function ingestPonto(env) {
  if (!discordConfigured(env)) throw fail(503, "Discord não configurado.");
  const settings = (await db(env, "rota_discord_settings?select=ponto_channel_id,ponto_last_message_id&id=eq.1", "GET"))[0] || {};
  if (!settings.ponto_channel_id) return { skipped: "sem canal de logs do ponto" };
  const report = { at: new Date().toISOString(), read: 0, saved: 0, ignored: 0 };
  let messages;
  try { messages = await readMessages(env, settings.ponto_channel_id, settings.ponto_last_message_id); }
  catch (error) {
    report.error = error.discordCode === 50001 || error.discordCode === 50013 || error.status === 404 ? NO_ACCESS : publicMessage(error);
    await saveRun(env, report);
    return report;
  }
  report.read = messages.length;
  const events = [];
  for (const m of messages) { const e = parsePontoMessage(m); if (e) events.push(e); else report.ignored++; }
  // Sem a permissão de conteúdo, o Discord entrega vazias as mensagens de outros bots: não avança, para não perder nada.
  const blank = messages.filter((m) => m.author && m.author.bot && !m.content && !(m.embeds || []).length).length;
  if (blank && !events.length) {
    report.error = BLANK;
    await saveRun(env, report);
    return report;
  }
  if (events.some((e) => e.voice_channel_id)) {
    const channels = await discordApi(env, "/guilds/" + env.DISCORD_GUILD_ID + "/channels").catch(() => []);
    const names = Object.fromEntries((channels || []).map((c) => [c.id, c.name]));
    for (const e of events) if (e.voice_channel_id) e.voice_channel_name = clean(plain(names[e.voice_channel_id] || ""), 100);
  }
  if (events.length) {
    await db(env, "rota_ponto_events", "POST", events, "resolution=ignore-duplicates,return=minimal");
    report.saved = events.length;
  }
  await saveRun(env, report, messages.length ? messages[messages.length - 1].id : null);
  return report;
}

async function saveRun(env, report, lastId) {
  const patch = { ponto_last_run: report };
  if (lastId) patch.ponto_last_message_id = lastId;
  await db(env, "rota_discord_settings?id=eq.1", "PATCH", patch, "return=minimal").catch(() => {});
}

// Segunda-feira 00:00 no horário de Brasília (UTC−3), em milissegundos UTC.
export function weekStart(now) {
  const br = new Date(now - 3 * 3600000), back = (br.getUTCDay() + 6) % 7;
  return Date.UTC(br.getUTCFullYear(), br.getUTCMonth(), br.getUTCDate() - back) + 3 * 3600000;
}

// Registros em ordem → quem está em serviço e as horas da semana. A duração de cada ponto fechado
// é a que o bot de ponto informa; o ponto aberto conta do início até agora, sem as pausas.
export function computePonto(events, now, start) {
  const people = {};
  const person = (id) => people[id] || (people[id] = { discordId: id, open: null, weekSeconds: 0, shifts: 0, authorName: "" });
  for (const e of events) {
    const p = person(e.discord_id), t = new Date(e.happened_at).getTime();
    if (e.author_name) p.authorName = e.author_name;
    if (e.action === "inicio") p.open = { start: t, paused: 0, pausedAt: null, voice: e.voice_channel_name || "", voiceId: e.voice_channel_id || "" };
    else if (e.action === "pausa") { if (p.open && p.open.pausedAt === null) p.open.pausedAt = t; }
    else if (e.action === "retorno") { if (p.open && p.open.pausedAt !== null) { p.open.paused += t - p.open.pausedAt; p.open.pausedAt = null; } }
    else if (e.action === "fim") {
      let worked = e.duration_seconds;
      if (worked == null && p.open) worked = Math.round(Math.max(0, (p.open.pausedAt !== null ? p.open.pausedAt : t) - p.open.start - p.open.paused) / 1000);
      if (t >= start && worked) { p.weekSeconds += worked; p.shifts++; }
      p.open = null;
    }
  }
  const onDuty = [];
  for (const p of Object.values(people)) {
    if (!p.open || now - p.open.start > STALE_MS) continue;
    const paused = p.open.pausedAt !== null;
    const seconds = Math.round(Math.max(0, (paused ? p.open.pausedAt : now) - p.open.start - p.open.paused) / 1000);
    onDuty.push({ discordId: p.discordId, since: new Date(p.open.start).toISOString(), seconds, paused, voice: p.open.voice, voiceId: p.open.voiceId });
    if (p.open.start >= start) p.weekSeconds += seconds;
  }
  onDuty.sort((a, b) => b.seconds - a.seconds);
  const week = Object.values(people).filter((p) => p.weekSeconds > 0).map((p) => ({ discordId: p.discordId, seconds: p.weekSeconds, shifts: p.shifts }))
    .sort((a, b) => b.seconds - a.seconds);
  return { onDuty, week, people };
}

// Quem é a pessoa no portal: a conta ligada a esse Discord; sem conta ligada, o apelido do log.
export async function whoIs(env, discordIds, people) {
  const ids = [...new Set(discordIds)].filter((id) => /^[0-9]{5,25}$/.test(id));
  const accounts = ids.length ? await db(env, "police_users?select=user_id,display_name,role,roster_id,login_id,photo_url,discord_id&removed_at=is.null&discord_id=in.(" + ids.join(",") + ")", "GET").catch(() => []) : [];
  const identities = await identitiesFor(env, accounts || []);
  const out = {};
  for (const a of accounts || []) { const id = identities[a.user_id]; if (id) out[a.discord_id] = { label: id.label, name: id.name, rank: id.rank, loginId: id.loginId, photoUrl: id.photoUrl, nameColor: id.nameColor, linked: true }; }
  for (const id of ids) {
    if (out[id]) continue;
    const raw = String((people[id] && people[id].authorName) || "").normalize("NFKC"), nick = parseNick(raw);
    const tag = (raw.match(/^\s*\[([^\]]{1,24})\]/) || [])[1]; // sigla do apelido: "[RCT] Dhon [29507]" → RCT
    out[id] = { label: tag ? clean(tag, 24) : "ROTA", name: nick.name || "Integrante", rank: "", loginId: nick.loginId, photoUrl: "", nameColor: "", linked: false };
  }
  return out;
}

// Registros recentes + quem está em serviço e horas da semana (página Bate-ponto, ROTA AO VIVO e rotina da VTR).
// Sem o ponto.sql rodado, devolve null.
export async function pontoState(env) {
  const now = Date.now(), start = weekStart(now), since = new Date(Math.min(start, now - READ_DAYS * 86400000)).toISOString();
  const [settings, events] = await Promise.all([
    db(env, "rota_discord_settings?select=ponto_channel_id,ponto_last_run&id=eq.1", "GET").then((r) => r[0] || {}).catch(() => null),
    db(env, "rota_ponto_events?select=message_id,discord_id,author_name,action,action_text,absence,duration_seconds,voice_channel_id,voice_channel_name,happened_at&happened_at=gte." + encodeURIComponent(since) + "&order=happened_at.asc,message_id.asc&limit=10000", "GET").catch(() => null)
  ]);
  if (!settings || !events) return null;
  return { now, start, settings, events, ...computePonto(events, now, start) };
}

// Unidades ao vivo (a cada minuto): em que canal de voz cada integrante da ROTA está agora (VTR, ROCAM, Águia…).
// O Discord só informa o canal de uma pessoa por vez; por isso cada rodada consulta quem está em serviço e mais
// alguns integrantes, em rodízio (LIVE_BUDGET cabe no limite de 50 subrequisições por execução do Cloudflare grátis).
// Se o Discord pedir para esperar (limite de chamadas), a rodada para ali e continua no próximo minuto.
// Fica em rota_discord_settings.ponto_live: { at, cursor, people: { discordId: { ch, at, nick } }, channels, stats, error }.
const LIVE_BUDGET = 20, LIVE_KEEP_MS = 5 * 60 * 1000;

// Canal de voz de uma pessoa, sem novas tentativas (as tentativas também contam no limite do Cloudflare).
async function voiceStateOf(env, id) {
  const response = await fetch("https://discord.com/api/v10/guilds/" + env.DISCORD_GUILD_ID + "/voice-states/" + id, { headers: { Authorization: "Bot " + env.DISCORD_BOT_TOKEN } });
  const last = response.headers.get("x-ratelimit-remaining") === "0"; // acabou a cota: esta resposta vale, a próxima chamada esperaria
  if (response.status === 404) return { ch: "", last }; // fora dos canais de voz
  if (response.status === 429) return { limited: true };
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error("O Discord recusou a operação (" + (body.message || response.status) + ")."), { status: 502, discordCode: body.code });
  return { ch: body.channel_id ? String(body.channel_id) : "", last };
}

export async function refreshPontoLive(env, state) {
  const ps = state || await pontoState(env);
  if (!ps || !ps.settings.ponto_channel_id) return { skipped: "bate-ponto desligado" };
  const guild = "/guilds/" + env.DISCORD_GUILD_ID, nowMs = Date.now(), nowIso = new Date(nowMs).toISOString();
  const prevRows = await db(env, "rota_discord_settings?select=ponto_live&id=eq.1", "GET").catch(() => []);
  const prev = (prevRows && prevRows[0] && prevRows[0].ponto_live) || {};
  try {
    const [members, mapping] = await Promise.all([
      discordApi(env, guild + "/members?limit=1000").catch(() => null),
      loadMapping(env).catch(() => ({ byRole: {} }))
    ]);
    // Integrantes da ROTA no servidor: quem tem algum cargo mapeado (patente ou tag) na aba Discord.
    const nick = {}, rota = [];
    for (const m of members || []) {
      const id = m.user && String(m.user.id);
      if (!id || m.user.bot || !(m.roles || []).some((r) => mapping.byRole[r] && mapping.byRole[r].kind !== "visitante")) continue;
      rota.push(id); nick[id] = clean(plain(String(m.nick || m.user.global_name || m.user.username || "").normalize("NFKC")), 80);
    }
    const duty = ps.onDuty.map((x) => x.discordId), others = rota.filter((id) => !duty.includes(id));
    const cursor = others.length ? Number(prev.cursor || 0) % others.length : 0;
    const batch = duty.concat(others.slice(cursor), others.slice(0, cursor)).slice(0, LIVE_BUDGET);
    const people = {}, seen = new Set();
    let error = "", limited = false, hidden = 0;
    for (const id of batch) {
      let voice;
      try { voice = await voiceStateOf(env, id); }
      catch (failure) {
        // Sem acesso ao canal em que ESSA pessoa está: pula só ela e segue com as outras.
        if (failure.discordCode === 50001 || failure.discordCode === 50013) { hidden++; people[id] = { ch: "", at: nowIso, nick: nick[id] || "", hidden: true }; seen.add(id); continue; }
        error = publicMessage(failure); break;
      }
      if (voice.limited) { limited = true; break; }
      people[id] = { ch: voice.ch, at: nowIso, nick: nick[id] || "" }; seen.add(id);
      if (voice.last) { limited = true; break; }
    }
    for (const [id, p] of Object.entries(prev.people || {})) { // quem não foi consultado agora mantém o canal visto há pouco
      if (!seen.has(id) && p && p.at && nowMs - new Date(p.at).getTime() < LIVE_KEEP_MS && (rota.includes(id) || duty.includes(id))) people[id] = { ...p, nick: nick[id] || p.nick || "" };
    }
    const channels = {};
    for (const c of (await discordApi(env, guild + "/channels").catch(() => [])) || []) {
      if (c.type === 2 || c.type === 4) channels[String(c.id)] = { name: clean(plain(c.name), 100), type: c.type, parent: c.parent_id ? String(c.parent_id) : "", pos: Number(c.position) || 0 };
    }
    if (!members) error = error || "não foi possível ler os membros do servidor (Server Members Intent)";
    const othersSeen = Math.max(0, seen.size - duty.filter((id) => seen.has(id)).length);
    const stats = { rota: rota.length, checked: seen.size, inVoice: Object.values(people).filter((p) => p.ch).length, voiceChannels: Object.values(channels).filter((c) => c.type === 2).length, limited, hidden };
    if (hidden && !error) error = hidden + (hidden === 1 ? " integrante está" : " integrantes estão") + " em canais de voz que o bot não enxerga (dê Ver canal ao ROTA Portal nesses canais)";
    const live = { at: nowIso, cursor: others.length ? (cursor + othersSeen) % others.length : 0, people, channels, stats, error };
    await db(env, "rota_discord_settings?id=eq.1", "PATCH", { ponto_live: live }, "return=minimal");
    return { ...stats, error };
  } catch (failure) {
    // Falhou no meio: mantém os dados anteriores e registra o motivo (aparece na aba Discord).
    await db(env, "rota_discord_settings?id=eq.1", "PATCH", { ponto_live: { ...prev, error: publicMessage(failure), errorAt: nowIso } }, "return=minimal").catch(() => {});
    throw failure;
  }
}

// GET /api/ponto: para os integrantes (e a administração).
export async function handlePonto(request, env) {
  if (request.method !== "GET") return json(405, { error: "Método não permitido." });
  try {
    await requireStaff(request, env);
    const ps = await pontoState(env);
    if (!ps) return json(200, { ready: false, configured: false, onDuty: [], week: [], log: [] });
    const { now, start, settings, events } = ps;
    const log = events.slice(-LOG_SIZE).reverse();
    const who = await whoIs(env, ps.onDuty.map((x) => x.discordId).concat(ps.week.map((x) => x.discordId), log.map((x) => x.discord_id)), ps.people);
    return json(200, {
      ready: true, configured: !!settings.ponto_channel_id, lastRun: settings.ponto_last_run || {},
      serverTime: new Date(now).toISOString(), weekStart: new Date(start).toISOString(),
      onDuty: ps.onDuty.map((x) => ({ ...x, who: who[x.discordId] })),
      week: ps.week.map((x) => ({ ...x, who: who[x.discordId] })),
      log: log.map((e) => ({ at: e.happened_at, action: e.action, text: e.action_text, absence: e.absence, seconds: e.duration_seconds, voice: e.voice_channel_name, who: who[e.discord_id] }))
    });
  } catch (error) {
    return json(error.status || 500, { error: publicMessage(error) });
  }
}

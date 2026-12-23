// Equipe: todas as contas ativas do portal com patente, ID e presença (online ou visto por último). Consulta pública.
import { json, publicMessage } from "./http.js";
import { supabase } from "./supabase.js";
import { rankLevel } from "./permissions.js";
import { identitiesFor } from "./identity.js";

export const ONLINE_MS = 150 * 1000; // visto nos últimos 2min30s = online

// Integrantes online agora (mesma regra da lista Equipe), da patente mais alta para a mais baixa. Usado no ROTA AO VIVO.
export async function onlineMembers(env) {
  const since = new Date(Date.now() - ONLINE_MS).toISOString();
  const people = await supabase(env, "/rest/v1/police_users?select=user_id,display_name,role,roster_id,login_id,photo_url,last_seen_at&enabled=eq.true&removed_at=is.null&last_seen_at=gte." + encodeURIComponent(since) + "&limit=300", { method: "GET" });
  const who = await identitiesFor(env, people || []);
  return (people || []).map((p) => who[p.user_id]).filter((id) => id && id.member)
    .map((id) => ({ label: id.label, name: id.name, rank: id.rank, loginId: id.loginId, photoUrl: id.photoUrl, nameColor: id.nameColor }))
    .sort((a, b) => (rankLevel(b.rank) - rankLevel(a.rank)) || a.name.localeCompare(b.name, "pt-BR"));
}

// Muita gente com o site aberto pede a mesma lista: ela é montada no máximo uma vez a cada 15 segundos por servidor.
// ?agora=1 (depois de trocar a própria foto) monta de novo.
const CACHE_MS = 15000;
let memo = { at: 0, body: null };
export function forgetTeamCache() { memo = { at: 0, body: null }; }

export async function handleTeam(request, env) {
  if (request.method !== "GET") return json(405, { error: "Método não permitido." });
  try {
    if (!memo.body || Date.now() - memo.at >= CACHE_MS || new URL(request.url).searchParams.has("agora")) {
      const body = await teamRows(env);
      memo = { at: Date.now(), body };
    }
    return json(200, memo.body);
  } catch (error) {
    return json(error.status || 500, { error: publicMessage(error) });
  }
}

async function teamRows(env) {
  const people = await supabase(env, "/rest/v1/police_users?select=user_id,display_name,role,roster_id,login_id,photo_url,last_seen_at&enabled=eq.true&removed_at=is.null&order=display_name.asc&limit=500", { method: "GET" });
  const who = await identitiesFor(env, people || []);
  const now = Date.now();
  const rows = (people || []).map((p) => {
    const id = who[p.user_id] || {};
    const seen = p.last_seen_at ? new Date(p.last_seen_at).getTime() : 0;
    return { label: id.label, name: id.name, rank: id.rank, role: id.member ? "integrante" : "visitante", loginId: id.loginId, photoUrl: id.photoUrl, nameColor: id.nameColor, online: !!seen && now - seen < ONLINE_MS, lastSeen: p.last_seen_at || null };
  }).sort((a, b) => (b.online - a.online) || ((b.role === "integrante") - (a.role === "integrante")) || (rankLevel(b.rank) - rankLevel(a.rank)) || a.name.localeCompare(b.name, "pt-BR"));
  return { rows, serverTime: new Date(now).toISOString() };
}

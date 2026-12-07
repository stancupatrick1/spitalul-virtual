// sv-mailer: trimite emailurile din coada din baza de date (sv_email_log).
//
// - La fiecare înscriere nouă, triggerul din baza de date apelează funcția asta.
// - Funcția NU primește adrese din cerere: ia singură din baza de date ce e de trimis
//   (confirmări noi, o campanie către o singură adresă – status 'test', test_to –
//   sau o campanie aprobată către toți abonații).
// - Cât timp sv_mail_config.mode = 'dry_run', nu pleacă niciun email: textul e doar
//   scris în sv_email_log, ca să-l poți verifica.
// - POST ?unsubscribe=<token> = dezabonare cu un clic (antetul List-Unsubscribe din email).
//
// Secrete (Supabase → Edge Functions → Secrets), necesare doar pentru modul live:
//   GMAIL_USER          adresa Gmail care trimite
//   GMAIL_APP_PASSWORD  parolă de aplicație Google (nu parola contului)

import { createClient } from "npm:@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const GMAIL_USER = Deno.env.get("GMAIL_USER") ?? "";
const GMAIL_APP_PASSWORD = Deno.env.get("GMAIL_APP_PASSWORD") ?? "";
const FUNCTION_URL = `${SUPABASE_URL}/functions/v1/sv-mailer`;
const BATCH = 20;

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

type Claimed = {
  log_id: number;
  kind: "confirmation" | "promo" | "promo_test";
  mode: "dry_run" | "live";
  to_email: string;
  name: string | null;
  device: string | null;
  unsub_token: string | null;
  campaign_id: number | null;
};

type Config = { from_name: string; reply_to: string | null; site_url: string };
type Campaign = { id: number; subject: string; body_text: string; body_html: string | null };
type Email = { subject: string; text: string; html: string };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// „stancu patrick” → „Stancu Patrick”
const nice = (n: string | null) =>
  (n ?? "").trim().replace(/\s+/g, " ").toLocaleLowerCase("ro").replace(/(^|[\s-])(\p{L})/gu, (_: string, a: string, b: string) => a + b.toLocaleUpperCase("ro"));

const DEVICE: Record<string, string> = { watch: "ceas", band: "brățară", both: "ceas și brățară" };

function unsubPage(cfg: Config, token: string | null) {
  return token ? `${cfg.site_url}/dezabonare.html?t=${token}` : `${cfg.site_url}/dezabonare.html`;
}

function layout(cfg: Config, bodyHtml: string, unsubUrl: string) {
  return `<!doctype html><html lang="ro"><body style="margin:0;background:#f9e6e4;font-family:Arial,Helvetica,sans-serif;color:#1c1a24">
<div style="max-width:560px;margin:0 auto;padding:28px 20px">
<p style="font-weight:700;font-size:18px;margin:0 0 20px"><span style="color:#c8102e">✚</span> Spitalul Virtual</p>
<div style="background:#fff;border-radius:12px;padding:24px;font-size:16px;line-height:1.55">${bodyHtml}</div>
<p style="font-size:13px;color:#6b5a5c;margin:18px 4px 0;line-height:1.5">
Ai primit acest email pentru că te-ai înscris pe <a href="${esc(cfg.site_url)}" style="color:#6b5a5c">${esc(cfg.site_url.replace(/^https?:\/\//, ""))}</a>.<br>
Nu mai vrei emailuri de la noi? <a href="${esc(unsubUrl)}" style="color:#6b5a5c">Dezabonează-te</a>.</p>
</div></body></html>`;
}

function confirmation(cfg: Config, c: Claimed): Email {
  const name = nice(c.name);
  const what = DEVICE[c.device ?? "both"] ?? DEVICE.both;
  const unsub = unsubPage(cfg, c.unsub_token);
  const paras = [
    `Salut${name ? `, ${name}` : ""}!`,
    `Îți mulțumim că te-ai înscris la Spitalul Virtual. Am primit înscrierea ta pentru ${what}.`,
    `Lucrăm încă la proiect: ceasul și brățara sunt în construcție, iar aplicația care va trimite datele în Apple Health și Google Health Connect e în lucru. Îți scriem când avem vești, de exemplu când poți testa sau comanda un dispozitiv.`,
    `Dacă nu tu ai făcut înscrierea, poți ignora acest email sau te poți dezabona de la linkul de mai jos.`,
    `Mulțumim,\nEchipa Spitalul Virtual`,
  ];
  const text = paras.join("\n\n") +
    `\n\n${cfg.site_url}\n\n—\nNu mai vrei emailuri de la noi? Dezabonează-te: ${unsub}\n`;
  const html = layout(cfg, paras.map((p) => `<p style="margin:0 0 14px">${esc(p).replace(/\n/g, "<br>")}</p>`).join(""), unsub);
  return { subject: "Te-ai înscris la Spitalul Virtual", text, html };
}

function promo(cfg: Config, c: Claimed, camp: Campaign): Email {
  const name = nice(c.name);
  const unsub = unsubPage(cfg, c.unsub_token);
  const fill = (s: string, h: boolean) => s.replaceAll("{{nume}}", h ? esc(name) : name);
  const text = fill(camp.body_text, false) + `\n\n—\nNu mai vrei emailuri de la noi? Dezabonează-te: ${unsub}\n`;
  const inner = camp.body_html
    ? fill(camp.body_html, true)
    : fill(camp.body_text, false).split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px">${esc(p).replace(/\n/g, "<br>")}</p>`).join("");
  return { subject: camp.subject, text, html: layout(cfg, inner, unsub) };
}

let transport: ReturnType<typeof nodemailer.createTransport> | null = null;
function mailer() {
  if (!GMAIL_USER || !GMAIL_APP_PASSWORD) throw new Error("lipsesc secretele GMAIL_USER / GMAIL_APP_PASSWORD");
  // Supabase blochează porturile 25 și 587, deci folosim SMTPS pe 465.
  transport ??= nodemailer.createTransport({
    host: "smtp.gmail.com", port: 465, secure: true,
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
  });
  return transport;
}

async function processQueue() {
  const { data: cfg, error: cfgErr } = await db.from("sv_mail_config")
    .select("from_name, reply_to, site_url").eq("id", 1).single();
  if (cfgErr) throw cfgErr;

  const { data: claimed, error } = await db.rpc("sv_claim_emails", { p_limit: BATCH });
  if (error) throw error;

  const campaigns = new Map<number, Campaign>();
  const out = { dry_run: 0, sent: 0, error: 0 };

  for (const c of (claimed ?? []) as Claimed[]) {
    let mail: Email;
    try {
      if (c.kind === "confirmation") {
        mail = confirmation(cfg, c);
      } else {
        if (!campaigns.has(c.campaign_id!)) {
          const { data, error } = await db.from("sv_campaigns")
            .select("id, subject, body_text, body_html").eq("id", c.campaign_id!).single();
          if (error) throw error;
          campaigns.set(c.campaign_id!, data);
        }
        if (c.kind === "promo_test") {
          const { data: who } = await db.from("sv_signups").select("name, unsub_token, unsubscribed_at")
            .ilike("email", c.to_email).order("id", { ascending: false }).limit(1).maybeSingle();
          if (who?.unsubscribed_at) throw new Error("destinatarul s-a dezabonat");
          if (who) { c.name = who.name; c.unsub_token = who.unsub_token; }
        }
        mail = promo(cfg, c, campaigns.get(c.campaign_id!)!);
      }
    } catch (e) {
      await finish(c, "error", null, String(e));
      out.error++;
      continue;
    }

    if (c.mode !== "live") {
      await finish(c, "dry_run", mail);
      out.dry_run++;
      continue;
    }

    try {
      const headers: Record<string, string> = {};
      if (c.unsub_token) {
        headers["List-Unsubscribe"] = `<${FUNCTION_URL}?unsubscribe=${c.unsub_token}>`;
        headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
      }
      await mailer().sendMail({
        from: { name: cfg.from_name, address: GMAIL_USER },
        to: c.to_email,
        replyTo: cfg.reply_to ?? undefined,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
        headers,
      });
      await finish(c, "sent", mail);
      out.sent++;
    } catch (e) {
      await finish(c, "error", mail, String(e));
      out.error++;
    }
  }
  return out;
}

async function finish(c: Claimed, status: "dry_run" | "sent" | "error", mail: Email | null, err?: string) {
  await db.from("sv_email_log").update({
    status, finished_at: new Date().toISOString(),
    subject: mail?.subject ?? null, body_text: mail?.text ?? null, error: err ?? null,
  }).eq("id", c.log_id);
  if (status === "sent" && c.kind === "confirmation") {
    await db.from("sv_signups").update({ confirmation_sent_at: new Date().toISOString() })
      .eq("unsub_token", c.unsub_token!);
  }
}

Deno.serve(async (req) => {
  const url = new URL(req.url);

  const token = url.searchParams.get("unsubscribe");
  if (token !== null) {
    if (req.method !== "POST") return new Response("Folosește pagina de dezabonare de pe site.", { status: 405 });
    if (!/^[0-9a-f-]{36}$/i.test(token)) return new Response("Link invalid.", { status: 400 });
    const { error } = await db.rpc("sv_unsubscribe", { p_token: token });
    if (error) return new Response("Eroare, încearcă din nou.", { status: 500 });
    return new Response("Te-ai dezabonat. Nu îți mai trimitem emailuri.");
  }

  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);
  try {
    return json({ ok: true, ...(await processQueue()) });
  } catch (e) {
    console.error(e);
    return json({ ok: false, error: "queue failed" }, 500);
  }
});

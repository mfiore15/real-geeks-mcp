import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const RAILWAY_URL  = (process.env.RAILWAY_URL  ?? '').replace(/\/$/, '');
const RG_SITE_UUID = (process.env.RG_SITE_UUID ?? '').trim();
const RG_USERNAME  = (process.env.RG_USERNAME  ?? '').trim();
const RG_PASSWORD  = (process.env.RG_PASSWORD  ?? '').trim();

if (!RAILWAY_URL) {
  process.stderr.write('ERROR: RAILWAY_URL environment variable is required\n');
  process.exit(1);
}

// ── HTTP helpers ──────────────────────────────────────────────────────────────

// Calls the local webhook server (Railway).
async function api(path) {
  const url = `${RAILWAY_URL}${path}`;
  let res;
  try {
    res = await fetch(url);
  } catch (err) {
    throw new Error(`Network error calling ${url}: ${err.message}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`${url} returned ${res.status}: ${text}`);
  }
  return res.json();
}

// Calls the Real Geeks Incoming Leads API.
// Docs: https://developers.realgeeks.com/incoming-leads-api/
// Auth: HTTP Basic (RG_USERNAME : RG_PASSWORD).
async function rgApi(leadId) {
  if (!RG_SITE_UUID || !RG_USERNAME || !RG_PASSWORD) {
    throw new Error('RG_SITE_UUID, RG_USERNAME, and RG_PASSWORD env vars are required for RG API calls');
  }
  const auth = Buffer.from(`${RG_USERNAME}:${RG_PASSWORD}`).toString('base64');
  const url  = `https://receivers.leadrouter.realgeeks.com/rest/sites/${RG_SITE_UUID}/leads/${leadId}`;
  let res;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
    });
  } catch (err) {
    throw new Error(`Network error calling RG API for lead ${leadId}: ${err.message}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw Object.assign(
      new Error(`RG API returned ${res.status} for lead ${leadId}`),
      { rgStatus: res.status, body: text },
    );
  }
  return res.json();
}

// ── Formatters ────────────────────────────────────────────────────────────────

function formatLead(l) {
  const name = [l.first_name, l.last_name].filter(Boolean).join(' ') || '(no name)';
  const lines = [
    `**${name}** — ${l.email ?? 'no email'}`,
    `  ID: ${l.id}${l.phone ? `  |  Phone: ${l.phone}` : ''}`,
    `  Visits: ${l.visits}  |  Property views: ${l.property_views}  |  Favorites: ${l.favorites}  |  Total activity: ${l.total_activities}`,
  ];
  if (l.last_seen)        lines.push(`  Last seen: ${l.last_seen}`);
  if (l.last_search_url)  lines.push(`  Last search: ${l.last_search_url}`);
  if (l.updated_at && !l.last_seen) lines.push(`  Last updated: ${l.updated_at}`);
  return lines.join('\n');
}

function formatActivity(a) {
  const who = [a.first_name, a.last_name].filter(Boolean).join(' ') || a.email || a.lead_id;
  const what = [a.activity_type, a.event_type].filter(Boolean).join('/');
  const where = a.url ? `  ${a.url}` : '';
  return `[${a.occurred_at}]  ${who}  —  ${what}${where}`;
}

// ── MCP server ────────────────────────────────────────────────────────────────

const server = new McpServer({
  name: 'real-geeks',
  version: '1.0.0',
});

// ── Tool: get_hot_leads ───────────────────────────────────────────────────────
server.tool(
  'get_hot_leads',
  'Returns leads sorted by most recent activity, with visit count, property views, favorites, last search URL, and last seen date.',
  {
    limit: z.number().int().min(1).max(100).default(20)
      .describe('Number of leads to return (default 20, max 100)'),
  },
  async ({ limit }) => {
    const data = await api(`/leads/hot?limit=${limit}`);
    if (!data.leads.length) {
      return { content: [{ type: 'text', text: 'No leads found.' }] };
    }
    const lines = [
      `**${data.leads.length} hottest leads** (sorted by most recent activity)\n`,
      ...data.leads.map((l, i) => `${i + 1}. ${formatLead(l)}`),
    ];
    return { content: [{ type: 'text', text: lines.join('\n\n') }] };
  }
);

// ── Tool: get_lead_by_email ───────────────────────────────────────────────────
server.tool(
  'get_lead_by_email',
  'Looks up a specific lead by email address and returns their full profile including activity history.',
  {
    email: z.string().email().describe('Email address to look up'),
  },
  async ({ email }) => {
    let lead;
    try {
      lead = await api(`/leads/search?email=${encodeURIComponent(email)}`);
    } catch (err) {
      if (err.message.includes('404')) {
        return { content: [{ type: 'text', text: `No lead found with email: ${email}` }] };
      }
      throw err;
    }

    const lines = [
      formatLead(lead),
      '',
      `**Activity history** (${lead.activities?.length ?? 0} events)`,
    ];
    if (lead.activities?.length) {
      lines.push(...lead.activities.map(a => `  • [${a.occurred_at}] ${a.activity_type ?? a.event_type}${a.url ? `  — ${a.url}` : ''}`));
    } else {
      lines.push('  (no activity recorded)');
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  }
);

// ── Tool: get_lead_by_id ──────────────────────────────────────────────────────
server.tool(
  'get_lead_by_id',
  'Looks up a lead by their Real Geeks ID and returns their full profile including activity history.',
  {
    lead_id: z.string().min(1).describe('Real Geeks lead ID (e.g. e0b8da0c745a497fbf818d2e998df56b)'),
  },
  async ({ lead_id }) => {
    let lead;
    try {
      lead = await api(`/leads/${encodeURIComponent(lead_id)}`);
    } catch (err) {
      if (err.message.includes('404')) {
        return { content: [{ type: 'text', text: `No lead found with ID: ${lead_id}` }] };
      }
      throw err;
    }

    const lines = [
      formatLead(lead),
      '',
      `**Activity history** (${lead.activities?.length ?? 0} events)`,
    ];
    if (lead.activities?.length) {
      lines.push(...lead.activities.map(
        a => `  • [${a.occurred_at}] ${a.activity_type ?? a.event_type}${a.url ? `  — ${a.url}` : ''}`,
      ));
    } else {
      lines.push('  (no activity recorded)');
    }
    if (lead.site_login_url) {
      lines.push(`\n  Site login URL: ${lead.site_login_url}`);
    }
    if (lead.needs_review) {
      lines.push('\n⚠️  Flagged for manual review — FUB enrichment failed for this lead.');
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  }
);

// ── Tool: bulk_enrich_from_rg ─────────────────────────────────────────────────
server.tool(
  'bulk_enrich_from_rg',
  [
    'Takes a list of Real Geeks lead IDs, fetches each lead\'s contact info directly from the',
    'Real Geeks Incoming Leads API (GET /sites/{site}/leads/{id}), then passes the email to the',
    'webhook server\'s /enrich endpoint which runs the full FUB matching pipeline.',
    'Requires RG_SITE_UUID, RG_USERNAME, and RG_PASSWORD environment variables.',
  ].join(' '),
  {
    lead_ids: z.array(z.string().min(1)).min(1).max(50)
      .describe('List of Real Geeks lead IDs to enrich (max 50 per call)'),
  },
  async ({ lead_ids }) => {
    const results = [];
    let enriched = 0, noMatch = 0, errors = 0;

    for (const lead_id of lead_ids) {
      // Step 1 — fetch contact info from the Real Geeks API
      let rgLead;
      try {
        rgLead = await rgApi(lead_id);
      } catch (err) {
        errors++;
        results.push(`❌ ${lead_id}: RG API error — ${err.message}`);
        continue;
      }

      const email = (rgLead.email ?? '').trim() || null;
      if (!email) {
        errors++;
        const name = [rgLead.first_name, rgLead.last_name].filter(Boolean).join(' ') || 'unknown';
        results.push(`⚠️  ${lead_id}: No email in RG profile (${name})`);
        continue;
      }

      // Step 2 — enrich via webhook server using the known RG email
      let enrichResult;
      try {
        enrichResult = await api(
          `/leads/${encodeURIComponent(lead_id)}/enrich?email=${encodeURIComponent(email)}`,
        );
      } catch (err) {
        errors++;
        if (err.message.includes('404')) {
          results.push(`⚠️  ${lead_id}: Not found in local database — webhook may not have received this lead yet`);
        } else {
          results.push(`❌ ${lead_id}: Enrich error — ${err.message}`);
        }
        continue;
      }

      if (enrichResult.matched) {
        enriched++;
        const c = enrichResult.contact;
        const name = [c.first_name, c.last_name].filter(Boolean).join(' ') || '(no name)';
        results.push(`✅ ${lead_id}: matched as "${name}" <${c.email ?? email}> via ${enrichResult.matched_by}`);
      } else {
        noMatch++;
        results.push(`🔍 ${lead_id}: RG email (${email}) not found in FUB — flagged for review`);
      }

      // 300 ms gap between leads to stay inside FUB rate limits
      await new Promise(r => setTimeout(r, 300));
    }

    const summary = `Processed ${lead_ids.length}: ✅ ${enriched} enriched  🔍 ${noMatch} not in FUB  ❌ ${errors} errors`;
    return { content: [{ type: 'text', text: [summary, '', ...results].join('\n') }] };
  }
);

// ── Tool: get_recent_activity ─────────────────────────────────────────────────
server.tool(
  'get_recent_activity',
  'Returns all activity events from the last N days across all leads, ordered most-recent first.',
  {
    days: z.number().int().min(1).max(365).default(7)
      .describe('Lookback window in days (default 7)'),
    limit: z.number().int().min(1).max(500).default(100)
      .describe('Maximum number of events to return (default 100)'),
  },
  async ({ days, limit }) => {
    const data = await api(`/activity?days=${days}&limit=${limit}`);
    if (!data.events.length) {
      return { content: [{ type: 'text', text: `No activity in the last ${days} day(s).` }] };
    }
    const lines = [
      `**${data.events.length} activity events** in the last ${days} day(s)\n`,
      ...data.events.map(formatActivity),
    ];
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  }
);

// ── Tool: get_leads_by_activity_type ─────────────────────────────────────────
server.tool(
  'get_leads_by_activity_type',
  'Returns leads that have performed a specific activity type (e.g. property_view, search, favorite, visit), ranked by how many times they did it.',
  {
    activity_type: z.enum(['property_view', 'visit', 'favorite', 'search', 'propertyview', 'favorites', 'visits'])
      .describe('Activity type to filter by'),
    limit: z.number().int().min(1).max(200).default(50)
      .describe('Number of leads to return (default 50)'),
    offset: z.number().int().min(0).default(0)
      .describe('Pagination offset'),
  },
  async ({ activity_type, limit, offset }) => {
    const data = await api(`/leads?activity_type=${encodeURIComponent(activity_type)}&limit=${limit}&offset=${offset}`);
    if (!data.leads.length) {
      return { content: [{ type: 'text', text: `No leads found with activity type: ${activity_type}` }] };
    }
    const lines = [
      `**${data.leads.length} leads** with \`${activity_type}\` activity\n`,
      ...data.leads.map((l, i) => {
        const base = formatLead(l);
        return `${i + 1 + offset}. ${base}\n   Matching activities: ${l.matching_activities}`;
      }),
    ];
    return { content: [{ type: 'text', text: lines.join('\n\n') }] };
  }
);

// ── Connect via stdio ─────────────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);

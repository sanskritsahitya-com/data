// scan_chhanda_errors.mjs
// Half-verse (h1 vs h2) + auto-learned canto-template metrical typo scanner.
// Uses the website's exact spa/public_html/utils/skrutable.bundle.js purely for
// l/g syllable-weight scansion — no resplit_lite midpoint guessing and no
// hardcoded meter-pattern tables.
//
// Usage (WSL Node 20):
//   node scan_chhanda_errors.mjs <textname> [<textname2> ...]
//   node scan_chhanda_errors.mjs --all [--include-epics] [--summary-only]
//
// Outputs a JSON array of flagged verses to stdout (unless --summary-only),
// and progress / per-text summary to stderr.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = path.resolve(__dirname, '..');
const WORKSPACE_ROOT = path.resolve(DATA_ROOT, '..');
const SKRUTABLE_PATH = path.join(WORKSPACE_ROOT, 'spa/public_html/utils/skrutable.bundle.js');
const CATALOG_PATH = path.join(WORKSPACE_ROOT, 'spa/public_html/catalog.json');

// Non-verse / reference directories in data/
const SKIP_DIRS = new Set(['code', 'dhatu', 'kosha', 'chhanda', 'ashtadhyayi', 'raw']);

// Epics, semi-epics, and texts with frequent ārṣa / un-sandhied metrical licenses
// skipped by default under --all (pass --include-epics or name them explicitly to scan).
const DEFAULT_EPIC_SKIP = new Set([
  'mahabharatam',
  'ramayanam',
  'mahabharatatatparyanirnaya',
  'yogavasishtham',
  'natyashastram',
  'arthashastram',
]);

// Load website's exact skrutable.bundle.js in a sandboxed VM context
function loadSkrutable() {
  const code = fs.readFileSync(SKRUTABLE_PATH, 'utf8');
  const ctx = { console, window: {}, self: {}, globalThis: {} };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  const Cls = ctx.Skrutable?.Skrutable || ctx.window?.Skrutable?.Skrutable;
  if (!Cls) throw new Error(`Could not load Skrutable from ${SKRUTABLE_PATH}`);
  return new Cls();
}

function scanHalf(skr, text) {
  const cleaned = text.replace(/\n+/g, ' ').replace(/[।॥]+/g, '').trim();
  if (!cleaned) return { weights: '', syllables: [] };
  const res = skr.identifyMeter(cleaned, 'DEV', 'none', false);
  const weights = (res?.syllableWeights || '').replace(/\s+/g, '');
  const syllables = res?.textSyllabified
    ? res.textSyllabified.trim().split(/\s+/).filter(Boolean)
    : [];
  return { weights, syllables };
}

function splitHalves(v) {
  // Strip trailing double danda and verse numbers
  const stripped = v.replace(/॥[\s०-९0-9]*$/g, '').trim();
  return stripped.split('।').map(s => s.trim()).filter(Boolean);
}

function moraeCount(weights) {
  let m = 0;
  for (let i = 0; i < weights.length; i++) {
    m += weights[i] === 'g' ? 2 : 1;
  }
  return m;
}

// Valid Āryā-family half-verse mātrā pairs:
// Āryā (30/27), Gīti (30/30), Upagīti (27/27), Udgīti (27/30), Āryāgīti (32/32)
function isAryaFamilyMorae(w1, w2) {
  const m1 = moraeCount(w1);
  const m2 = moraeCount(w2);
  return (
    (m1 === 30 && m2 === 27) ||
    (m1 === 27 && m2 === 30) ||
    (m1 === 30 && m2 === 30) ||
    (m1 === 27 && m2 === 27) ||
    (m1 === 32 && m2 === 32)
  );
}

// Check if two half-verses are mutually self-consistent in some valid meter
// (used to avoid flagging deliberate meter switches inside a canto).
function isSelfConsistentVerse(h1, h2) {
  if (!h1 || !h2) return false;
  if (isAryaFamilyMorae(h1, h2)) return true;
  if (h1.length !== h2.length) return false;
  if (h1.length === 16) {
    return h1.slice(12, 15) === 'lgl' && h2.slice(12, 15) === 'lgl';
  }
  if (h1.length < 12) return false;
  const mid = Math.floor(h1.length / 2);
  // Allow differences only at pāda-start (Upajāti) and pāda-end (anceps) positions
  const allowed = new Set([0, mid - 1, mid, h1.length - 1]);
  // For odd-length ardhasamavṛttas (e.g. 12+13 puṣpitāgrā, 10+11 viyoginī), also allow mid-1/mid
  if (h1.length % 2 === 1) {
    allowed.add(mid - 1);
    allowed.add(mid);
  }
  for (let i = 0; i < h1.length; i++) {
    if (!allowed.has(i) && h1[i] !== h2[i]) return false;
  }
  return true;
}

function editDistance(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

function loadTextData(textName) {
  const dir = path.join(DATA_ROOT, textName);
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir)
    .filter(f => f.startsWith(textName) && f.endsWith('.json'))
    .sort();
  const verses = [];
  for (const file of files) {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    for (const entry of (raw.data || [])) {
      if (typeof entry === 'object' && entry !== null && typeof entry.v === 'string' && entry.v.trim()) {
        verses.push({ file, entry });
      }
    }
  }
  return verses;
}

function getAllCatalogTexts(includeEpics) {
  const cat = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  const textCats = new Set(cat.textCategories || []);
  const out = [];
  for (const it of (cat.items || [])) {
    if (!textCats.has(it.category)) continue;
    const key = it.link.replace(/^\/|\/$/g, '');
    if (SKIP_DIRS.has(key)) continue;
    if (!includeEpics && (it.category === 'purana' || DEFAULT_EPIC_SKIP.has(key))) continue;
    out.push({ key, category: it.category });
  }
  return out;
}

function scanText(skr, textName) {
  const verses = loadTextData(textName);
  if (verses.length === 0) return [];

  // Group by chapter
  const byChapter = new Map();
  for (const item of verses) {
    const c = String(item.entry.c ?? '');
    if (!byChapter.has(c)) byChapter.set(c, []);
    byChapter.get(c).push(item);
  }

  const results = [];
  for (const [c, items] of byChapter.entries()) {
    const scanned = items.map(({ file, entry }) => {
      const halves = splitHalves(entry.v);
      const halfScans = halves.map(h => scanHalf(skr, h));
      return { file, entry, halves, halfScans };
    });

    // Learn dominant half-verse template from canto body (excluding last 3 verses)
    const body = scanned.length >= 10 ? scanned.slice(0, -3) : scanned;
    const lenCounts = {};
    for (const s of body) {
      if (s.halfScans.length === 2) {
        for (const hs of s.halfScans) {
          if (hs.weights.length > 0) {
            lenCounts[hs.weights.length] = (lenCounts[hs.weights.length] || 0) + 1;
          }
        }
      }
    }
    const sortedLens = Object.entries(lenCounts).sort((a, b) => b[1] - a[1]);
    const domLen = sortedLens.length ? Number(sortedLens[0][0]) : 0;
    const domLenRatio = sortedLens.length ? sortedLens[0][1] / Math.max(1, body.length * 2) : 0;

    let template = null;
    if (domLen >= 14 && domLenRatio >= 0.70) {
      const domHalves = [];
      for (const s of body) {
        if (s.halfScans.length === 2) {
          for (const hs of s.halfScans) {
            if (hs.weights.length === domLen) domHalves.push(hs.weights);
          }
        }
      }
      const chars = [];
      for (let i = 0; i < domLen; i++) {
        let l = 0, g = 0;
        for (const w of domHalves) { if (w[i] === 'l') l++; else if (w[i] === 'g') g++; }
        const tot = l + g;
        if (tot > 0 && l / tot >= 0.90) chars.push('l');
        else if (tot > 0 && g / tot >= 0.90) chars.push('g');
        else chars.push('?');
      }
      template = { len: domLen, pattern: chars.join('') };
    }

    for (let idx = 0; idx < scanned.length; idx++) {
      const { file, entry, halves, halfScans } = scanned[idx];
      const id = entry.c != null ? `${entry.c}.${entry.n}` : String(entry.n);
      const isTail = scanned.length >= 10 && idx >= scanned.length - 3;

      const ctx = {};
      if (entry.anv) ctx.anv = entry.anv;
      if (entry.pc) ctx.pc = entry.pc;
      if (entry.ch) ctx.ch = entry.ch;

      if (halves.length !== 2) {
        // Allow clean 3-half ṣaṭpadī (6-pāda anuṣṭubh: 3 halves of 16 syl each with lgl at 12..14)
        const isCleanShatpadi =
          halves.length === 3 &&
          halfScans.every(hs => hs.weights.length === 16 && hs.weights.slice(12, 15) === 'lgl');
        if (!isCleanShatpadi) {
          results.push({
            text: textName,
            file,
            id,
            n: entry.n,
            kind: 'non_2_halves',
            halvesCount: halves.length,
            halfWeights: halfScans.map(hs => hs.weights),
            v: entry.v,
            ctx,
          });
        }
        continue;
      }

      const h1 = halfScans[0].weights;
      const h2 = halfScans[1].weights;
      const halfSyllables = [halfScans[0].syllables, halfScans[1].syllables];

      // Mode A: Compare against auto-learned canto template (non-tail verses)
      if (template && !isTail) {
        const issues = [];
        for (const [hIdx, h] of [[1, h1], [2, h2]]) {
          if (h.length !== template.len) {
            issues.push(`h${hIdx}:len=${h.length}(exp ${template.len})`);
          } else {
            const diffs = [];
            for (let i = 0; i < template.len; i++) {
              if (template.pattern[i] !== '?' && h[i] !== template.pattern[i]) {
                diffs.push(`${i + 1}:${h[i]}!=exp(${template.pattern[i]})`);
              }
            }
            if (diffs.length) issues.push(`h${hIdx}:[${diffs.join(',')}]`);
          }
        }
        // Skip deliberate meter switches where h1 & h2 are completely self-consistent in another meter
        if (issues.length && !isSelfConsistentVerse(h1, h2)) {
          results.push({
            text: textName,
            file,
            id,
            n: entry.n,
            kind: 'canto_template_mismatch',
            template: template.pattern,
            issues,
            halfWeights: [h1, h2],
            halfSyllables,
            v: entry.v,
            ctx,
          });
        }
        continue;
      }

      // Mode B: Verse-internal h1 vs h2 symmetry (mixed cantos, unchaptered texts, canto-end verses)
      if (isAryaFamilyMorae(h1, h2)) continue;

      if (h1.length !== h2.length) {
        results.push({
          text: textName,
          file,
          id,
          n: entry.n,
          kind: 'h1_h2_len_mismatch',
          issues: [`len1=${h1.length} vs len2=${h2.length} (ed=${editDistance(h1, h2)})`],
          halfWeights: [h1, h2],
          halfSyllables,
          v: entry.v,
          ctx,
        });
      } else if (h1.length === 16) {
        const bad = [];
        if (h1.slice(12, 15) !== 'lgl') bad.push(`h1[13-15]=${h1.slice(12, 15)}`);
        if (h2.slice(12, 15) !== 'lgl') bad.push(`h2[13-15]=${h2.slice(12, 15)}`);
        if (bad.length) {
          results.push({
            text: textName,
            file,
            id,
            n: entry.n,
            kind: 'anushtubh_cadence',
            issues: bad,
            halfWeights: [h1, h2],
            halfSyllables,
            v: entry.v,
            ctx,
          });
        }
      } else if (h1.length >= 12) {
        const mid = Math.floor(h1.length / 2);
        const ignored = new Set([0, mid - 1, mid, h1.length - 1]);
        const diffPos = [];
        for (let i = 0; i < h1.length; i++) {
          if (!ignored.has(i) && h1[i] !== h2[i]) diffPos.push(i + 1);
        }
        // Only flag small diffs (1-3) so viṣamavṛttas (e.g. udgatā) don't false-positive
        if (diffPos.length >= 1 && diffPos.length <= 3) {
          results.push({
            text: textName,
            file,
            id,
            n: entry.n,
            kind: 'h1_h2_weight_mismatch',
            issues: [`diffPos=[${diffPos.join(',')}]`],
            halfWeights: [h1, h2],
            halfSyllables,
            v: entry.v,
            ctx,
          });
        }
      }
    }
  }

  return results;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error('Usage: node scan_chhanda_errors.mjs <textname> [...] | --all [--include-epics] [--summary-only]');
    process.exit(1);
  }

  const includeEpics = args.includes('--include-epics');
  const summaryOnly = args.includes('--summary-only');
  const runAll = args.includes('--all');
  const explicit = args.filter(a => !a.startsWith('--'));

  const targets = runAll
    ? getAllCatalogTexts(includeEpics).map(x => x.key)
    : explicit;

  const skr = loadSkrutable();
  const allResults = [];
  const perTextCounts = [];

  for (const textName of targets) {
    const res = scanText(skr, textName);
    allResults.push(...res);
    if (res.length > 0) {
      const byKind = {};
      for (const r of res) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
      perTextCounts.push({ text: textName, total: res.length, byKind });
    }
  }

  perTextCounts.sort((a, b) => b.total - a.total);
  process.stderr.write(`\nScanned ${targets.length} texts. Total flagged verses: ${allResults.length} across ${perTextCounts.length} texts.\n`);
  for (const row of perTextCounts) {
    const breakdown = Object.entries(row.byKind).map(([k, v]) => `${k}:${v}`).join(', ');
    process.stderr.write(`  ${row.text.padEnd(28)} ${String(row.total).padStart(4)}  (${breakdown})\n`);
  }

  if (!summaryOnly) {
    console.log(JSON.stringify(allResults, null, 2));
  }
}

main();

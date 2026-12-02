#!/usr/bin/env node
/**
 * Sync docs from a GitHub issue.
 *
 * Called by .github/workflows/docs-sync-from-issues.yml when an issue carries
 * the `docs-needed` label. Reads an issue created from the "Docs update" issue
 * form (.github/ISSUE_TEMPLATE/docs-update.yml), applies the requested change
 * to a Markdown file in docs/, and writes step outputs that the workflow uses
 * to open a pull request.
 *
 * Inputs (env):  ISSUE_TITLE, ISSUE_BODY, ISSUE_URL, ISSUE_NUMBER
 *                (DOCS_REVIEWER is also set by the workflow; the PR step assigns the reviewer.)
 * Outputs:       pr_title, pr_body, summary  (written to $GITHUB_OUTPUT)
 *
 * No dependencies. Node 20+.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DOCS_DIR = path.resolve(process.cwd(), 'docs');

// Dropdown label in the issue form -> folder in docs/ (+ optional filename prefix)
const PRODUCTS = {
  'Footnotes Made Easy':             { dir: 'footnotes-made-easy', prefix: '' },
  'Footnotes Made Easy Pro':         { dir: 'footnotes-made-easy', prefix: 'pro-' },
  'Account & Billing':               { dir: 'account', prefix: '' },
  'Bulk Variations for WooCommerce': { dir: 'bulk-variations-for-woocommerce', prefix: '' },
  'Page Categorizer':                { dir: 'page-categorizer', prefix: '' },
  'Debug Log Inspector':             { dir: 'lumiblog-debug-log-inspector', prefix: '' },
};

const ACTIONS = {
  'Append to the end of the page':        'append',
  'Add a changelog entry (newest first)': 'changelog',
  'Replace the whole page':               'replace',
  'Create a new page':                    'create',
};

// Field labels as they appear in the issue form (### headings in the body)
const FIELD = {
  product: 'Product',
  page:    'Page',
  action:  'Change type',
  content: 'Content',
  notes:   'Notes for the reviewer',
};

class InputError extends Error {}

/**
 * Parse an issue-form body ("### Label\n\nvalue") into { label: value }.
 * Only the form's own labels start a new field, so `###` headings inside the
 * Markdown content (e.g. "### Fixed" in a changelog entry) stay in the value.
 */
export function parseIssueForm(body) {
  const fields = {};
  const labels = new Set(Object.values(FIELD));
  const lines = String(body || '').replace(/\r\n/g, '\n').split('\n');
  let current = null;
  for (const line of lines) {
    const m = line.match(/^### +(.+?)\s*$/);
    if (m && labels.has(m[1]) && !(m[1] in fields)) {
      current = m[1];
      fields[current] = [];
    } else if (current) {
      fields[current].push(line);
    }
  }
  for (const key of Object.keys(fields)) {
    let value = fields[key].join('\n').replace(/^\n+|\s+$/g, '');
    if (value === '_No response_') value = '';
    fields[key] = value;
  }
  return fields;
}

/** Turn the free-text page field into a safe path relative to docs/. */
export function resolvePage(productLabel, pageInput) {
  const product = PRODUCTS[productLabel];
  if (!product) {
    throw new InputError(`Unknown product "${productLabel}". Expected one of: ${Object.keys(PRODUCTS).join(', ')}.`);
  }

  let slug = String(pageInput || '').trim().toLowerCase()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.(md|html)$/, '');
  if (slug === '' || slug === 'index' || slug === 'overview') slug = 'README';

  if (slug !== 'README' && !/^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)?$/.test(slug)) {
    throw new InputError(`Page "${pageInput}" is not a valid slug. Use lowercase letters, numbers and hyphens, e.g. \`faq\` or \`settings/display\`.`);
  }

  if (product.prefix && slug !== 'README') {
    const base = path.posix.basename(slug);
    if (!base.startsWith(product.prefix)) {
      const dir = path.posix.dirname(slug);
      slug = (dir === '.' ? '' : dir + '/') + product.prefix + base;
    }
  }

  const rel = path.posix.join(product.dir, `${slug}.md`);
  const abs = path.resolve(DOCS_DIR, rel);
  if (!abs.startsWith(DOCS_DIR + path.sep)) {
    throw new InputError(`Page "${pageInput}" resolves outside docs/.`);
  }
  return { rel: `docs/${rel}`, abs };
}

/** Apply the change and return the new file contents. */
export function applyChange(action, existing, content) {
  const body = content.replace(/\s+$/, '');
  switch (action) {
    case 'append':
      return existing.replace(/\s+$/, '') + '\n\n' + body + '\n';

    case 'changelog': {
      // Insert above the first "## " heading (the latest release), keeping the
      // "# Changelog" title and intro paragraph on top.
      const lines = existing.split('\n');
      const idx = lines.findIndex((l) => /^## /.test(l));
      if (idx === -1) return existing.replace(/\s+$/, '') + '\n\n' + body + '\n';
      const before = lines.slice(0, idx).join('\n').replace(/\s+$/, '');
      const after = lines.slice(idx).join('\n');
      return `${before}\n\n${body}\n\n${after}`;
    }

    case 'replace':
    case 'create':
      return body + '\n';

    default:
      throw new InputError(`Unknown action "${action}".`);
  }
}

function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  const delim = `EOF_${crypto.randomBytes(8).toString('hex')}`;
  const line = `${name}<<${delim}\n${value}\n${delim}\n`;
  if (file) fs.appendFileSync(file, line);
  else process.stdout.write(line);
}

function main() {
  const number = process.env.ISSUE_NUMBER || '?';
  const url = process.env.ISSUE_URL || '';
  const title = (process.env.ISSUE_TITLE || '').trim();

  const fields = parseIssueForm(process.env.ISSUE_BODY);
  const missing = [FIELD.product, FIELD.page, FIELD.action, FIELD.content]
    .filter((f) => !fields[f]);
  if (missing.length) {
    throw new InputError(
      `Issue #${number} is missing: ${missing.join(', ')}. ` +
      'Open it with the "Docs update" issue form so the fields can be read.'
    );
  }

  const action = ACTIONS[fields[FIELD.action]];
  if (!action) {
    throw new InputError(`Unknown change type "${fields[FIELD.action]}". Expected one of: ${Object.keys(ACTIONS).join(', ')}.`);
  }

  const { rel, abs } = resolvePage(fields[FIELD.product], fields[FIELD.page]);
  const exists = fs.existsSync(abs);

  if (action === 'create' && exists) {
    throw new InputError(`${rel} already exists. Choose "Replace the whole page" or "Append to the end of the page" instead.`);
  }
  if (action !== 'create' && !exists) {
    throw new InputError(`${rel} does not exist. Check the page slug, or choose "Create a new page".`);
  }

  const before = exists ? fs.readFileSync(abs, 'utf8') : '';
  const after = applyChange(action, before, fields[FIELD.content]);

  if (after === before) {
    console.log(`No change to ${rel}.`);
  } else {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, after);
    console.log(`Updated ${rel} (${action}).`);
  }

  // build.py only builds pages it lists, so a new page needs registering by hand.
  const buildPy = fs.existsSync('build.py') ? fs.readFileSync('build.py', 'utf8') : '';
  const registered = buildPy.includes(`'${rel}'`);

  const actionText = {
    append: 'Appended to',
    changelog: 'Added a changelog entry to',
    replace: 'Replaced',
    create: 'Created',
  }[action];

  const summary = `${actionText} \`${rel}\`.` +
    (registered ? '' : ' This page is not in `build.py` yet, so it will not be published until it is added to `PAGES`, `PAGE_SEQUENCE` and `SIDEBAR`.');

  const prTitle = `docs: ${title || `update ${rel}`} (#${number})`.slice(0, 250);

  const checklist = [
    '- [ ] Content is accurate and matches the current plugin version',
    '- [ ] Headings and formatting render correctly',
  ];
  if (!registered) checklist.push('- [ ] Page added to `PAGES`, `PAGE_SEQUENCE` and `SIDEBAR` in `build.py`');

  const blocks = [
    `Closes #${number}`,
    summary,
    [
      '| | |',
      '|---|---|',
      `| Product | ${fields[FIELD.product]} |`,
      `| File | \`${rel}\` |`,
      `| Change | ${fields[FIELD.action]} |`,
      `| Source issue | ${url} |`,
    ].join('\n'),
  ];
  if (fields[FIELD.notes]) blocks.push(`**Notes from the issue:**\n\n${fields[FIELD.notes]}`);
  blocks.push(`**Before merging:**\n${checklist.join('\n')}`);
  blocks.push('_Opened automatically from the issue by the docs-sync workflow._');
  const prBody = blocks.join('\n\n');

  setOutput('pr_title', prTitle);
  setOutput('pr_body', prBody);
  setOutput('summary', summary);
}

const isDirectRun = import.meta.url === `file://${path.resolve(process.argv[1] || '')}`;
if (isDirectRun) {
  try {
    main();
  } catch (err) {
    if (err instanceof InputError) {
      console.log(`::error::${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}

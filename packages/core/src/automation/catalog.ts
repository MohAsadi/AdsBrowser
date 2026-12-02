/** Ready-made workflow templates and cookie-robot site presets (served by the API; the UI hard-codes no URLs). */
import type { Workflow } from './workflow.js';

export interface WorkflowTemplate { id: string; name: string; description: string; workflow: Workflow }

export const WORKFLOW_TEMPLATES: WorkflowTemplate[] = [
  {
    id: 'warmup', name: 'Open sites & scroll (warm-up)',
    description: 'Visits a few sites, scrolls like a person and waits a random time on each.',
    workflow: {
      name: 'Open sites & scroll (warm-up)',
      vars: { site1: 'https://example.com/', site2: 'https://example.org/' },
      steps: [
        { type: 'navigate', url: '{{site1}}' },
        { type: 'randomDelay', minMs: 1500, maxMs: 4000 },
        { type: 'loop', count: 3, steps: [{ type: 'scroll', y: 400 }, { type: 'randomDelay', minMs: 600, maxMs: 1800 }] },
        { type: 'navigate', url: '{{site2}}' },
        { type: 'randomDelay', minMs: 1500, maxMs: 4000 },
        { type: 'scroll', to: 'bottom' },
      ],
    },
  },
  {
    id: 'login-fill', name: 'Login form fill (placeholders)',
    description: 'Fills a login form from variables. Put your own address and selectors in; pass the password as a run variable (it is never stored in the run history).',
    workflow: {
      name: 'Login form fill',
      vars: { loginUrl: 'https://example.com/login', username: 'user@example.com', password: '' },
      steps: [
        { type: 'navigate', url: '{{loginUrl}}' },
        { type: 'waitLoad' },
        { type: 'type', selector: 'input[name=username], input[type=email]', text: '{{username}}', humanize: true },
        { type: 'type', selector: 'input[type=password]', text: '{{password}}', humanize: true },
        { type: 'pressKey', key: 'Enter' },
        { type: 'waitLoad' },
      ],
    },
  },
  {
    id: 'screenshot', name: 'Screenshot a page',
    description: 'Opens a page, waits for it to load and saves a screenshot to the run.',
    workflow: {
      name: 'Screenshot a page',
      vars: { pageUrl: 'https://example.com/' },
      steps: [
        { type: 'navigate', url: '{{pageUrl}}' },
        { type: 'waitLoad' },
        { type: 'screenshot', path: 'page.png' },
      ],
    },
  },
  {
    id: 'search-click', name: 'Search and click',
    description: 'Types a query into a search box, submits and clicks the first result (adjust the selectors for your site).',
    workflow: {
      name: 'Search and click',
      vars: { searchUrl: 'https://example.com/', query: 'hello world' },
      steps: [
        { type: 'navigate', url: '{{searchUrl}}' },
        { type: 'type', selector: 'input[type=search], input[name=q]', text: '{{query}}', humanize: true },
        { type: 'pressKey', key: 'Enter' },
        { type: 'waitLoad' },
        { type: 'if', selector: 'a', then: [{ type: 'click', selector: 'a' }, { type: 'waitLoad' }], else: [{ type: 'screenshot', path: 'no-results.png' }] },
        { type: 'extract', selector: 'h1', saveAs: 'heading', continueOnError: true },
      ],
    },
  },
];

export interface SitePreset { id: string; label: string; sites: string[] }
export const SITE_PRESETS: SitePreset[] = [
  { id: 'news', label: 'News', sites: ['bbc.com', 'cnn.com', 'reuters.com', 'theguardian.com', 'apnews.com', 'npr.org', 'aljazeera.com', 'bloomberg.com'] },
  { id: 'shopping', label: 'Shopping', sites: ['amazon.com', 'ebay.com', 'walmart.com', 'etsy.com', 'target.com', 'bestbuy.com', 'aliexpress.com'] },
  { id: 'general', label: 'General', sites: ['wikipedia.org', 'reddit.com', 'imdb.com', 'weather.com', 'stackoverflow.com', 'github.com', 'medium.com'] },
  { id: 'tech', label: 'Tech', sites: ['theverge.com', 'techcrunch.com', 'arstechnica.com', 'wired.com', 'engadget.com', 'cnet.com'] },
];

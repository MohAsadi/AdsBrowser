/** Login-page catalog of common sites. Static data served by GET /v1/accounts/presets: nothing is fetched remotely and the UI hard-codes no URLs. */
export interface AccountPreset { id: string; label: string; loginUrl: string }

export const ACCOUNT_PRESETS: AccountPreset[] = [
  { id: 'google', label: 'Google', loginUrl: 'https://accounts.google.com/signin' },
  { id: 'facebook', label: 'Facebook', loginUrl: 'https://www.facebook.com/login' },
  { id: 'meta-business', label: 'Meta Business Suite', loginUrl: 'https://business.facebook.com/' },
  { id: 'instagram', label: 'Instagram', loginUrl: 'https://www.instagram.com/accounts/login/' },
  { id: 'x', label: 'X (Twitter)', loginUrl: 'https://x.com/i/flow/login' },
  { id: 'linkedin', label: 'LinkedIn', loginUrl: 'https://www.linkedin.com/login' },
  { id: 'tiktok', label: 'TikTok', loginUrl: 'https://www.tiktok.com/login' },
  { id: 'reddit', label: 'Reddit', loginUrl: 'https://www.reddit.com/login/' },
  { id: 'pinterest', label: 'Pinterest', loginUrl: 'https://www.pinterest.com/login/' },
  { id: 'discord', label: 'Discord', loginUrl: 'https://discord.com/login' },
  { id: 'telegram', label: 'Telegram Web', loginUrl: 'https://web.telegram.org/' },
  { id: 'twitch', label: 'Twitch', loginUrl: 'https://www.twitch.tv/login' },
  { id: 'github', label: 'GitHub', loginUrl: 'https://github.com/login' },
  { id: 'gitlab', label: 'GitLab', loginUrl: 'https://gitlab.com/users/sign_in' },
  { id: 'microsoft', label: 'Microsoft', loginUrl: 'https://login.live.com/' },
  { id: 'apple', label: 'Apple ID', loginUrl: 'https://appleid.apple.com/sign-in' },
  { id: 'amazon', label: 'Amazon', loginUrl: 'https://www.amazon.com/ap/signin' },
  { id: 'ebay', label: 'eBay', loginUrl: 'https://signin.ebay.com/signin/' },
  { id: 'etsy', label: 'Etsy', loginUrl: 'https://www.etsy.com/signin' },
  { id: 'shopify', label: 'Shopify', loginUrl: 'https://accounts.shopify.com/lookup' },
  { id: 'walmart', label: 'Walmart', loginUrl: 'https://www.walmart.com/account/login' },
  { id: 'aliexpress', label: 'AliExpress', loginUrl: 'https://login.aliexpress.com/' },
  { id: 'paypal', label: 'PayPal', loginUrl: 'https://www.paypal.com/signin' },
  { id: 'stripe', label: 'Stripe', loginUrl: 'https://dashboard.stripe.com/login' },
  { id: 'dropbox', label: 'Dropbox', loginUrl: 'https://www.dropbox.com/login' },
  { id: 'slack', label: 'Slack', loginUrl: 'https://slack.com/signin' },
  { id: 'wordpress', label: 'WordPress.com', loginUrl: 'https://wordpress.com/log-in' },
  { id: 'netflix', label: 'Netflix', loginUrl: 'https://www.netflix.com/login' },
  { id: 'spotify', label: 'Spotify', loginUrl: 'https://accounts.spotify.com/login' },
];

export function findPreset(name: string): AccountPreset | undefined {
  const n = name.trim().toLowerCase();
  return ACCOUNT_PRESETS.find((p) => p.id === n || p.label.toLowerCase() === n);
}

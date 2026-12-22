/**
 * The product's name, shown next to the logo and in browser tab titles.
 * Set NEXT_PUBLIC_APP_NAME at build time to rename it (it is baked into the
 * client bundle like every NEXT_PUBLIC_ variable).
 */
export const APP_NAME = process.env.NEXT_PUBLIC_APP_NAME?.trim() || 'Billing';

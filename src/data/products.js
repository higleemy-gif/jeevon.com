/**
 * Local product catalogue.
 *
 * The app reads products from the Supabase `products` table first (see
 * `useProducts`) and falls back to this array when Supabase is unconfigured,
 * unreachable, or has no active rows, so the landing page is never blank.
 *
 * Production currently has no `products` table, so THIS ARRAY IS WHAT VISITORS
 * SEE on jeevon.shop. Edit it here, then build and deploy.
 *
 * `price: null` falls back to `DEFAULT_UNIT_PRICE` in `src/config/site.js`.
 * `image_url: null` renders the built-in illustrated placeholder; otherwise
 * point it at a file in /public by absolute URL.
 *
 * Photo sources:
 *   /products/raymond-suit.jpg        Unsplash, photo-1667284152861-36e03571486a
 *                                     (free for commercial use, no attribution required)
 *   /products/family-grocery-kit.jpg  supplied by Jeevon (copied from images/grocery.jpg)
 */
export const FALLBACK_PRODUCTS = [
  {
    id: 'raymond-suits',
    name: 'Raymond Suits',
    description: 'A Raymond suit for weddings, festivals and the office.',
    category: 'Apparel',
    price: 4500,
    image_url: '/products/raymond-suit.jpg',
  },
  {
    id: 'family-grocery-kit',
    name: 'Family Grocery Kit',
    description: 'Everyday kitchen staples for the whole family, packed together in one kit.',
    category: 'Grocery',
    price: 7500,
    image_url: '/products/family-grocery-kit.jpg',
  },
]

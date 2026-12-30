/** Select only public branding fields. esbuild drops the rest of the desktop manifest. */
export { name as productSlug, productName as productLabel } from '../package.json';

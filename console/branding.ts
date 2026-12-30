import { productLabel } from './product.ts';

/** Keep the Coo mark legible on a collapsed rail and name the distribution beside it. */
export function tinaLettering(doc: Document): SVGGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const group = doc.createElementNS(ns, 'g');
  group.classList.add('companion-brand-tail');
  group.setAttribute('stroke', 'none');
  group.setAttribute('fill', 'currentColor');
  group.setAttribute('font-family', 'system-ui, sans-serif');
  const label = (text: string, y: number, size: number, spacing: number, weight: number) => {
    const t = doc.createElementNS(ns, 'text');
    t.setAttribute('x', '187');
    t.setAttribute('y', String(y));
    t.setAttribute('font-size', String(size));
    t.setAttribute('letter-spacing', String(spacing));
    t.setAttribute('font-weight', String(weight));
    t.textContent = text;
    group.append(t);
  };
  label('Tina', 109, 108, -5, 760);
  label(productLabel.slice('Tina '.length).toUpperCase(), 154, 36, 4, 650);
  return group;
}

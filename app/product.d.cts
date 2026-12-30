type ProductSlug = 'tina-self-evolution' | 'tina-learning' | 'tina-personal';
type Identity = Readonly<{
  slug: ProductSlug;
  label: string;
  appId: string;
  base: boolean;
  port: number;
  petPort: number;
  mobilePort: number;
  peerPort: number;
}>;
declare const product: Identity & {
  readonly products: readonly ProductSlug[];
  productOf(pkg: { name: string; productName: string }): Identity;
};
export = product;

import type product from './product.cjs';
type Identity = ReturnType<typeof product.productOf>;
export function checkData(data: string, identity?: Identity): boolean;
export function claimData(data: string, identity?: Identity): void;
export function claimDeployment(deploy: string, identity?: Identity): void;

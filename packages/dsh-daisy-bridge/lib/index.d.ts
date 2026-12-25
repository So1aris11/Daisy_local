export const name: string;
export const inject: string[];
export function execute(ctx: any, body: any): Promise<any>;
export function apply(ctx: any): void;

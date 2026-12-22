export declare const WANTED_FUSES: Record<number, boolean>;
export declare function fuseConfig(): Record<string, unknown>;
export declare function wrongFuses(wire: Record<string, number>): string[];

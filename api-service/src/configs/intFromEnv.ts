export const intFromEnv = (value: string | undefined, fallback: number): number => {
    const parsed = value === undefined ? NaN : parseInt(value);
    return Number.isNaN(parsed) ? fallback : parsed;
};

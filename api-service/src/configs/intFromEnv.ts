export const intFromEnv = (value: string | undefined, fallback: number, minimum = 1): number => {
    const parsed = value === undefined ? NaN : parseInt(value);
    return Number.isNaN(parsed) || parsed < minimum ? fallback : parsed;
};

// Prices a provider's page announces for a later day without a table that prints them, so no sheet carries them yet.
// The daily ending check names each one and fails from its day, until a sheet prices the class for that provider.
// `read` is the day the page was found to say so: a sheet read earlier could not know.
export const ANNOUNCED = [
  {
    provider: 'google',
    tokenClasses: ['cache_write_5m', 'cache_write_1h', 'cache_write_30m', 'cache_write_unspecified'],
    read: '2026-12-21',
    from: '2027-01-12',
    what: 'cache writes on Gemini 4 models at 1.25 times the input price',
  },
];

module.exports = {
  transform: {
    '^.+\\.(t|j)sx?$': '@swc/jest',
  },
  testEnvironment: 'node',
  testMatch: ['**/__tests__/**/*.test.ts'],
  // dotenv first: the database guard (O3) must see the URL from .env too
  setupFiles: ['dotenv/config', '<rootDir>/jest.dbGuard.js'],
};

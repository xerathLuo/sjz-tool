module.exports = {
  packagerConfig: {
    asar: { unpack: '**/{src/loot-*.cjs,src/loot-data/**,node_modules/**}' },
    executableName: 'XtsDesk',
    ignore: [/^\/tests?(?:\/|$)/, /^\/docs(?:\/|$)/, /^\/README\.md$/, /^\/forge\.config\.cjs$/,
      /^\/src\/catalog-data\.json$/, /^\/src\/loot-data\/icons\.json\.gz$/],
  },
  makers: [{ name: '@electron-forge/maker-zip', platforms: ['win32'] }],
};

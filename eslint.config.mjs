import nextConfig from "eslint-config-next";

const eslintConfig = [
  ...nextConfig,
  {
    rules: {
      "@next/next/no-img-element": "off", // Disabled to avoid Vercel image optimization costs
      "@next/next/no-page-custom-font": "off", // Fonts loaded cleanly via Google Fonts CSS in RootLayout
    },
  },
];

export default eslintConfig;

import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@lecture-assistant/shared"],
  webpack: (config) => {
    config.resolve.extensionAlias = {
      ...(config.resolve.extensionAlias ?? {}),
      ".js": [".ts", ".tsx", ".js"],
    };
    return config;
  },
};

export default nextConfig;

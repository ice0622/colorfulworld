/** @type {import('next').NextConfig} */
const nextConfig = {
  images: {
    // 既存記事は public/images をローカル配信。CMS の新規アップロードは Vercel Blob。
    remotePatterns: [
      { protocol: "https", hostname: "*.public.blob.vercel-storage.com" },
    ],
  },
  redirects: async () => {
    return [];
  },
  // バイクナビの Web 画面（public/nav/ の静的ファイル。元は ice0622/playground の road-surface-map）
  rewrites: async () => {
    return [{ source: "/nav", destination: "/nav/index.html" }];
  },
};

export default nextConfig;

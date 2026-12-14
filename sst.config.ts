/// <reference path="./.sst/platform/config.d.ts" />

// Static site: S3 + CloudFront, no build step (site/ is served as-is).
export default $config({
  app(input) {
    return {
      name: "plainterly-web",
      removal: input?.stage === "production" ? "retain" : "remove",
      home: "aws",
      providers: { aws: { region: "us-west-2" } },
    };
  },
  async run() {
    const site = new sst.aws.StaticSite("Site", {
      path: "site",
      // SST's default marks non-HTML files immutable for a year, but our JS
      // isn't content-hashed, so browsers would keep stale app.js after a
      // deploy. Revalidate everything instead (ETags keep this cheap);
      // CloudFront itself is invalidated on every deploy.
      assets: {
        fileOptions: [{ files: "**", cacheControl: "public,max-age=0,must-revalidate" }],
      },
      // DNS stays at Namecheap (dns: false); SST attaches the pre-issued
      // *.rovingcog.com wildcard cert and we CNAME the subdomain to CloudFront.
      domain:
        $app.stage === "production"
          ? {
              name: "plainterly.rovingcog.com",
              dns: false,
              cert: "arn:aws:acm:us-east-1:068586632286:certificate/1a02df3c-4e96-42c2-8c50-2e5dbdb45172",
            }
          : undefined,
    });

    return { url: site.url };
  },
});

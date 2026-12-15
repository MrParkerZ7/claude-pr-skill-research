import * as aws from '@pulumi/aws'
import * as pulumi from '@pulumi/pulumi'
import type { ApiArtifact, WebFile } from './files.ts'
import { cacheControl, contentType } from './files.ts'
import type { Settings } from './settings.ts'
import { isBurstable } from './settings.ts'
import { PROJECT, commonTags, tags } from './tags.ts'
import { API_PORT, apiUserData } from './userData.ts'
import { viewerAccessCode } from './viewerAccess.ts'

/**
 * CloudFront's managed policies, by their fixed ids (the same in every account): caching for the web files, no
 * caching and every viewer header but `Host` for the API, and the standard security headers on every response.
 */
export const MANAGED_POLICY = {
  cachingOptimized: '658327ea-f89d-4fab-a63d-7e88639e58f6',
  cachingDisabled: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
  allViewerExceptHostHeader: 'b689b0a8-53d0-40ab-baf2-68738e2966ac',
  securityHeaders: '67f7725c-6f97-4210-82d7-5512b31e9d03',
} as const

/** The prefix list of the addresses CloudFront reaches an origin from; the API's port is open to these only. */
export const CLOUDFRONT_ORIGIN_FACING = 'com.amazonaws.global.cloudfront.origin-facing'

/** The paths CloudFront sends to the API; everything else is a web file. */
export const API_PATHS = ['/api/*', '/actuator/*'] as const

export const VPC_CIDR = '10.42.0.0/16'
export const SUBNET_CIDR = '10.42.1.0/24'

/**
 * The zone the API's subnet goes in: the first, by name, of the region's own Availability Zones that offers the
 * instance type. `offered` may also name Local Zones the account opted into; they sort first and are left out.
 */
export function firstZone(offered: string[], regionZones: string[], instanceType: string): string {
  const first = offered.filter((zone) => regionZones.includes(zone)).sort()[0]
  if (first === undefined) {
    throw new Error(`no availability zone of this region offers ${instanceType}`)
  }
  return first
}

/**
 * What the instance's role may do: read its one jar, and what Session Manager needs for a shell (the minimal set AWS
 * documents for a custom instance profile). Not `AmazonSSMManagedInstanceCore`, which also reads every Parameter Store
 * value in the account.
 */
export function instancePolicy(artifactBucketArn: string, jarKey: string): Record<string, unknown> {
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'ReadTheJar',
        Effect: 'Allow',
        Action: 's3:GetObject',
        Resource: `${artifactBucketArn}/${jarKey}`,
      },
      {
        Sid: 'SessionManager',
        Effect: 'Allow',
        Action: [
          'ssm:UpdateInstanceInformation',
          'ssmmessages:CreateControlChannel',
          'ssmmessages:CreateDataChannel',
          'ssmmessages:OpenControlChannel',
          'ssmmessages:OpenDataChannel',
        ],
        Resource: '*',
      },
    ],
  }
}

/** The SSM public parameter that holds the latest Amazon Linux 2023 AMI for an architecture. */
export function amiParameter(arch: Settings['arch']): string {
  return `/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-${arch}`
}

/** A bucket policy statement that refuses any request not made over TLS. */
export function tlsOnly(bucketArn: string): Record<string, unknown> {
  return {
    Sid: 'TlsOnly',
    Effect: 'Deny',
    Principal: '*',
    Action: 's3:*',
    Resource: [bucketArn, `${bucketArn}/*`],
    Condition: { Bool: { 'aws:SecureTransport': 'false' } },
  }
}

export type StackOutputs = {
  url: pulumi.Output<string>
  distributionId: pulumi.Output<string>
  apiInstanceId: pulumi.Output<string>
  apiOrigin: pulumi.Output<string>
  webBucket: pulumi.Output<string>
  artifactBucket: pulumi.Output<string>
}

/** A private bucket: every public access blocked, and the bucket owner owns every object (ACLs off). */
function privateBucket(
  name: string,
  settings: Settings,
  opts: pulumi.CustomResourceOptions,
): aws.s3.Bucket {
  const bucket = new aws.s3.Bucket(
    name,
    { forceDestroy: true, tags: tags(settings.stack, name) },
    opts,
  )
  new aws.s3.BucketPublicAccessBlock(
    name,
    {
      bucket: bucket.id,
      blockPublicAcls: true,
      blockPublicPolicy: true,
      ignorePublicAcls: true,
      restrictPublicBuckets: true,
    },
    opts,
  )
  new aws.s3.BucketOwnershipControls(
    name,
    { bucket: bucket.id, rule: { objectOwnership: 'BucketOwnerEnforced' } },
    opts,
  )
  return bucket
}

/**
 * The whole deployment: the API's jar on one EC2 instance in a public subnet, behind an Elastic IP, its port open to
 * CloudFront only; the
 * web build in a private S3 bucket read through Origin Access Control; and one CloudFront distribution in front of
 * both, which lets in only the viewers `allowedCidrs` names.
 */
export function createStack(
  settings: Settings,
  web: WebFile[],
  artifact: ApiArtifact,
): StackOutputs {
  const { stack } = settings
  // An explicit provider reads no `aws:` stack setting itself, so each one it needs is passed in.
  const provider = new aws.Provider('aws', {
    region: settings.region as aws.Region,
    allowedAccountIds: settings.accountIds,
    ...(settings.profile === undefined ? {} : { profile: settings.profile }),
    defaultTags: { tags: commonTags(stack) },
  })
  const opts: pulumi.CustomResourceOptions = { provider }
  const invoke: pulumi.InvokeOutputOptions = { provider }

  // ---- network: one VPC, one public subnet in a zone that offers the instance type
  const vpc = new aws.ec2.Vpc(
    'network',
    {
      cidrBlock: VPC_CIDR,
      enableDnsSupport: true,
      enableDnsHostnames: true,
      tags: tags(stack, 'network'),
    },
    opts,
  )
  const gateway = new aws.ec2.InternetGateway(
    'network',
    { vpcId: vpc.id, tags: tags(stack, 'network') },
    opts,
  )
  const regionZones = aws.getAvailabilityZonesOutput(
    { state: 'available', filters: [{ name: 'zone-type', values: ['availability-zone'] }] },
    invoke,
  )
  const offerings = aws.ec2.getInstanceTypeOfferingsOutput(
    {
      locationType: 'availability-zone',
      filters: [{ name: 'instance-type', values: [settings.instanceType] }],
    },
    invoke,
  )
  const subnet = new aws.ec2.Subnet(
    'network-public',
    {
      vpcId: vpc.id,
      cidrBlock: SUBNET_CIDR,
      availabilityZone: pulumi
        .all([offerings.locations, regionZones.names])
        .apply(([offered, zones]) => firstZone(offered, zones, settings.instanceType)),
      // The instance's one public address is its Elastic IP, below.
      mapPublicIpOnLaunch: false,
      tags: tags(stack, 'network', 'public'),
    },
    // The zone is chosen when the subnet is created. A later change in which zones offer the type would replace it, and
    // a replacement with the same range is refused while the old subnet stands.
    { ...opts, ignoreChanges: ['availabilityZone'] },
  )
  const routes = new aws.ec2.RouteTable(
    'network-public',
    {
      vpcId: vpc.id,
      routes: [{ cidrBlock: '0.0.0.0/0', gatewayId: gateway.id }],
      tags: tags(stack, 'network', 'public'),
    },
    opts,
  )
  const association = new aws.ec2.RouteTableAssociation(
    'network-public',
    { subnetId: subnet.id, routeTableId: routes.id },
    opts,
  )

  // ---- the API's security group: its port from CloudFront only; out to anywhere (packages, S3)
  const apiGroup = new aws.ec2.SecurityGroup(
    'api',
    {
      vpcId: vpc.id,
      description: 'pr-skill research API: its port from CloudFront only',
      tags: tags(stack, 'api'),
    },
    opts,
  )
  const cloudfrontRanges = aws.ec2.getManagedPrefixListOutput(
    { name: CLOUDFRONT_ORIGIN_FACING },
    invoke,
  )
  new aws.vpc.SecurityGroupIngressRule(
    'api-from-cloudfront',
    {
      securityGroupId: apiGroup.id,
      description: 'the API port, from CloudFront origin-facing addresses',
      ipProtocol: 'tcp',
      fromPort: API_PORT,
      toPort: API_PORT,
      prefixListId: cloudfrontRanges.id,
      tags: tags(stack, 'api', 'from-cloudfront'),
    },
    opts,
  )
  const egress = new aws.vpc.SecurityGroupEgressRule(
    'api-out',
    {
      securityGroupId: apiGroup.id,
      description: 'out: packages, the artifact bucket, Systems Manager',
      ipProtocol: '-1',
      cidrIpv4: '0.0.0.0/0',
      tags: tags(stack, 'api', 'out'),
    },
    opts,
  )

  // ---- the API's jar, in a private bucket of its own
  const artifacts = privateBucket('artifacts', settings, opts)
  new aws.s3.BucketPolicy(
    'artifacts',
    {
      bucket: artifacts.id,
      policy: artifacts.arn.apply((arn) =>
        JSON.stringify({ Version: '2012-10-17', Statement: [tlsOnly(arn)] }),
      ),
    },
    opts,
  )
  const jar = new aws.s3.BucketObjectv2(
    'api-jar',
    {
      bucket: artifacts.id,
      key: artifact.key,
      source: new pulumi.asset.FileAsset(artifact.source),
      contentType: 'application/java-archive',
      metadata: { sha256: artifact.sha256 },
    },
    opts,
  )

  // ---- the instance's role: read that one jar, and Session Manager for a shell without SSH
  const role = new aws.iam.Role(
    'api',
    {
      assumeRolePolicy: JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'ec2.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      }),
      tags: tags(stack, 'api'),
    },
    opts,
  )
  const rolePolicy = new aws.iam.RolePolicy(
    'api',
    {
      role: role.id,
      policy: artifacts.arn.apply((arn) => JSON.stringify(instancePolicy(arn, artifact.key))),
    },
    opts,
  )
  const profile = new aws.iam.InstanceProfile(
    'api',
    { role: role.name, tags: tags(stack, 'api') },
    opts,
  )

  // ---- the API: one instance, replaced whenever its jar (and so its first-boot script) changes
  const ami = aws.ssm.getParameterOutput({ name: amiParameter(settings.arch) }, invoke)
  const instance = new aws.ec2.Instance(
    'api',
    {
      ami: ami.value,
      instanceType: settings.instanceType,
      subnetId: subnet.id,
      vpcSecurityGroupIds: [apiGroup.id],
      iamInstanceProfile: profile.name,
      userData: artifacts.bucket.apply((bucket) =>
        apiUserData({ region: settings.region, bucket, key: artifact.key }),
      ),
      userDataReplaceOnChange: true,
      metadataOptions: {
        httpEndpoint: 'enabled',
        httpTokens: 'required',
        httpPutResponseHopLimit: 1,
      },
      rootBlockDevice: {
        volumeType: 'gp3',
        volumeSize: 8,
        encrypted: true,
        deleteOnTermination: true,
      },
      ...(isBurstable(settings.instanceType)
        ? { creditSpecification: { cpuCredits: 'standard' } }
        : {}),
      tags: tags(stack, 'api'),
    },
    { ...opts, dependsOn: [jar, rolePolicy, association, egress] },
  )
  // A fixed address, so CloudFront's origin survives a stop and start, and a replacement keeps the same name.
  const address = new aws.ec2.Eip(
    'api',
    { domain: 'vpc', instance: instance.id, tags: tags(stack, 'api') },
    { ...opts, dependsOn: [gateway] },
  )

  // ---- the web build, in a private bucket CloudFront reads through Origin Access Control
  const site = privateBucket('web', settings, opts)
  for (const file of web) {
    new aws.s3.BucketObjectv2(
      `web/${file.key}`,
      {
        bucket: site.id,
        key: file.key,
        source: new pulumi.asset.FileAsset(file.source),
        contentType: contentType(file.key),
        cacheControl: cacheControl(file.key),
      },
      opts,
    )
  }
  const access = new aws.cloudfront.OriginAccessControl(
    'web',
    {
      description: 'pr-skill research: CloudFront reads the web bucket',
      originAccessControlOriginType: 's3',
      signingBehavior: 'always',
      signingProtocol: 'sigv4',
    },
    opts,
  )

  // ---- CloudFront: the allowlist on every request, web files cached, the API passed through uncached
  const viewerAccess = new aws.cloudfront.Function(
    'viewer-access',
    {
      runtime: 'cloudfront-js-2.0',
      comment: 'pr-skill research: only the allowed IPv4 ranges',
      code: viewerAccessCode(settings.allowedCidrs),
      publish: true,
    },
    opts,
  )
  const checkViewer = [{ eventType: 'viewer-request', functionArn: viewerAccess.arn }]
  const distribution = new aws.cloudfront.Distribution(
    'site',
    {
      enabled: true,
      comment: `pr-skill research (${stack})`,
      isIpv6Enabled: false,
      httpVersion: 'http2and3',
      priceClass: settings.priceClass,
      defaultRootObject: 'index.html',
      origins: [
        {
          originId: 'web',
          domainName: site.bucketRegionalDomainName,
          originAccessControlId: access.id,
        },
        {
          originId: 'api',
          domainName: address.publicDns,
          customOriginConfig: {
            httpPort: API_PORT,
            httpsPort: 443,
            originProtocolPolicy: 'http-only',
            originSslProtocols: ['TLSv1.2'],
            // The stream sends a keepalive every 15 s, so a 30 s silence means the API is gone.
            originReadTimeout: 30,
            originKeepaliveTimeout: 5,
          },
        },
      ],
      defaultCacheBehavior: {
        targetOriginId: 'web',
        viewerProtocolPolicy: 'redirect-to-https',
        allowedMethods: ['GET', 'HEAD'],
        cachedMethods: ['GET', 'HEAD'],
        compress: true,
        cachePolicyId: MANAGED_POLICY.cachingOptimized,
        responseHeadersPolicyId: MANAGED_POLICY.securityHeaders,
        functionAssociations: checkViewer,
      },
      orderedCacheBehaviors: API_PATHS.map((pathPattern) => ({
        pathPattern,
        targetOriginId: 'api',
        // A redirect would turn a POST into a GET, so plain HTTP is refused instead.
        viewerProtocolPolicy: 'https-only',
        allowedMethods: ['GET', 'HEAD', 'OPTIONS', 'PUT', 'POST', 'PATCH', 'DELETE'],
        cachedMethods: ['GET', 'HEAD'],
        // Nothing in the chain compresses, so text/event-stream passes unbuffered (ARCHITECTURE.md § Dev and preview servers).
        compress: false,
        cachePolicyId: MANAGED_POLICY.cachingDisabled,
        originRequestPolicyId: MANAGED_POLICY.allViewerExceptHostHeader,
        responseHeadersPolicyId: MANAGED_POLICY.securityHeaders,
        functionAssociations: checkViewer,
      })),
      restrictions: { geoRestriction: { restrictionType: 'none' } },
      viewerCertificate: { cloudfrontDefaultCertificate: true },
      tags: tags(stack, 'web', 'cdn'),
    },
    opts,
  )
  new aws.s3.BucketPolicy(
    'web',
    {
      bucket: site.id,
      policy: pulumi.all([site.arn, distribution.arn]).apply(([bucketArn, distributionArn]) =>
        JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            tlsOnly(bucketArn),
            {
              Sid: 'CloudFrontReads',
              Effect: 'Allow',
              Principal: { Service: 'cloudfront.amazonaws.com' },
              Action: 's3:GetObject',
              Resource: `${bucketArn}/*`,
              Condition: { StringEquals: { 'AWS:SourceArn': distributionArn } },
            },
          ],
        }),
      ),
    },
    opts,
  )

  // ---- a cost budget on the project tag, when the stack names someone to tell
  if (settings.budget !== undefined) {
    const { email, monthlyUsd } = settings.budget
    const notify = (notificationType: string, threshold: number) => ({
      notificationType,
      comparisonOperator: 'GREATER_THAN',
      threshold,
      thresholdType: 'PERCENTAGE',
      subscriberEmailAddresses: [email],
    })
    new aws.budgets.Budget(
      'cost',
      {
        budgetType: 'COST',
        limitAmount: monthlyUsd.toFixed(2),
        limitUnit: 'USD',
        timeUnit: 'MONTHLY',
        // This filter matches no spend until `project` is activated as a cost allocation tag in AWS Billing, by hand (in
        // an organization, from the management account). AWS lists a new tag key some hours after its first use.
        costFilters: [{ name: 'TagKeyValue', values: [`user:project$${PROJECT}`] }],
        // Gross cost: an account's credits would otherwise hide a flood until they ran out.
        costTypes: { includeCredit: false, includeRefund: false },
        notifications: [notify('ACTUAL', 80), notify('ACTUAL', 100), notify('FORECASTED', 100)],
        tags: tags(stack, 'cost'),
      },
      opts,
    )
  }

  return {
    url: pulumi.interpolate`https://${distribution.domainName}`,
    distributionId: distribution.id,
    apiInstanceId: instance.id,
    apiOrigin: address.publicDns,
    webBucket: site.bucket,
    artifactBucket: artifacts.bucket,
  }
}

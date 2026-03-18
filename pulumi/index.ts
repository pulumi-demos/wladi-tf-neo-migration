import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const config = new pulumi.Config();
const projectName = config.get("projectName") || "neo-demo";
const vpcCidr = config.get("vpcCidr") || "10.0.0.0/16";
const instanceType = config.get("instanceType") || "t3.micro";
const dbUsername = config.get("dbUsername") || "admin";
const dbPassword = config.requireSecret("dbPassword");

// Default tags applied to all resources (mirrors Terraform provider default_tags)
const defaultTags: Record<string, string> = {
    Project: "neo-migration-demo",
    Environment: "dev",
    ManagedBy: "terraform",
};

// ---------------------------------------------------------------------------
// Data Sources
// ---------------------------------------------------------------------------

const availableAzs = aws.getAvailabilityZones({ state: "available" });

const amazonLinuxAmi = aws.ec2.getAmi({
    mostRecent: true,
    owners: ["amazon"],
    filters: [
        { name: "name", values: ["al2023-ami-2023.*-x86_64"] },
        { name: "virtualization-type", values: ["hvm"] },
    ],
});

// ---------------------------------------------------------------------------
// VPC
// ---------------------------------------------------------------------------

const vpc = new aws.ec2.Vpc("main", {
    cidrBlock: vpcCidr,
    enableDnsHostnames: true,
    enableDnsSupport: true,
    instanceTenancy: "default",
    tags: { ...defaultTags, Name: `${projectName}-vpc` },
});

const igw = new aws.ec2.InternetGateway("main", {
    vpcId: vpc.id,
    tags: { ...defaultTags, Name: `${projectName}-igw` },
});

const natEip = new aws.ec2.Eip("nat", {
    domain: "vpc",
    tags: { ...defaultTags, Name: `${projectName}-nat-eip` },
});

// ---------------------------------------------------------------------------
// Subnets
// ---------------------------------------------------------------------------

const publicSubnets: aws.ec2.Subnet[] = [];
for (let i = 0; i < 2; i++) {
    const subnet = new aws.ec2.Subnet(`public[${i}]`, {
        vpcId: vpc.id,
        cidrBlock: availableAzs.then(azs => {
            // cidrsubnet(var.vpc_cidr, 8, i) => 10.0.0.0/24, 10.0.1.0/24
            const third = i;
            return `10.0.${third}.0/24`;
        }),
        availabilityZone: availableAzs.then(azs => azs.names[i]),
        mapPublicIpOnLaunch: true,
        tags: { ...defaultTags, Name: `${projectName}-public-${i + 1}`, Tier: "public" },
    });
    publicSubnets.push(subnet);
}

const privateSubnets: aws.ec2.Subnet[] = [];
for (let i = 0; i < 2; i++) {
    const subnet = new aws.ec2.Subnet(`private[${i}]`, {
        vpcId: vpc.id,
        cidrBlock: availableAzs.then(azs => {
            // cidrsubnet(var.vpc_cidr, 8, i + 10) => 10.0.10.0/24, 10.0.11.0/24
            const third = i + 10;
            return `10.0.${third}.0/24`;
        }),
        availabilityZone: availableAzs.then(azs => azs.names[i]),
        tags: { ...defaultTags, Name: `${projectName}-private-${i + 1}`, Tier: "private" },
    });
    privateSubnets.push(subnet);
}

// ---------------------------------------------------------------------------
// NAT Gateway
// ---------------------------------------------------------------------------

const natGw = new aws.ec2.NatGateway("main", {
    allocationId: natEip.id,
    subnetId: publicSubnets[0].id,
    tags: { ...defaultTags, Name: `${projectName}-nat` },
}, { dependsOn: [igw] });

// ---------------------------------------------------------------------------
// Route Tables
// ---------------------------------------------------------------------------

const publicRt = new aws.ec2.RouteTable("public", {
    vpcId: vpc.id,
    routes: [{
        cidrBlock: "0.0.0.0/0",
        gatewayId: igw.id,
    }],
    tags: { ...defaultTags, Name: `${projectName}-public-rt` },
});

const privateRt = new aws.ec2.RouteTable("private", {
    vpcId: vpc.id,
    routes: [{
        cidrBlock: "0.0.0.0/0",
        natGatewayId: natGw.id,
    }],
    tags: { ...defaultTags, Name: `${projectName}-private-rt` },
});

// Route Table Associations
for (let i = 0; i < 2; i++) {
    new aws.ec2.RouteTableAssociation(`public[${i}]`, {
        subnetId: publicSubnets[i].id,
        routeTableId: publicRt.id,
    });
}

for (let i = 0; i < 2; i++) {
    new aws.ec2.RouteTableAssociation(`private[${i}]`, {
        subnetId: privateSubnets[i].id,
        routeTableId: privateRt.id,
    });
}

// ---------------------------------------------------------------------------
// Security Groups
// ---------------------------------------------------------------------------

const albSg = new aws.ec2.SecurityGroup("alb", {
    namePrefix: `${projectName}-alb-`,
    vpcId: vpc.id,
    description: "Security group for the application load balancer",
    ingress: [{
        description: "HTTP from anywhere",
        fromPort: 80,
        toPort: 80,
        protocol: "tcp",
        cidrBlocks: ["0.0.0.0/0"],
    }],
    egress: [{
        fromPort: 0,
        toPort: 0,
        protocol: "-1",
        cidrBlocks: ["0.0.0.0/0"],
    }],
    tags: { ...defaultTags, Name: `${projectName}-alb-sg` },
});

const appSg = new aws.ec2.SecurityGroup("app", {
    namePrefix: `${projectName}-app-`,
    vpcId: vpc.id,
    description: "Security group for the application server",
    ingress: [{
        description: "HTTP from ALB",
        fromPort: 80,
        toPort: 80,
        protocol: "tcp",
        securityGroups: [albSg.id],
    }],
    egress: [{
        fromPort: 0,
        toPort: 0,
        protocol: "-1",
        cidrBlocks: ["0.0.0.0/0"],
    }],
    tags: { ...defaultTags, Name: `${projectName}-app-sg` },
});

const dbSg = new aws.ec2.SecurityGroup("db", {
    namePrefix: `${projectName}-db-`,
    vpcId: vpc.id,
    description: "Security group for the RDS database",
    ingress: [{
        description: "MySQL from app",
        fromPort: 3306,
        toPort: 3306,
        protocol: "tcp",
        securityGroups: [appSg.id],
    }],
    egress: [{
        fromPort: 0,
        toPort: 0,
        protocol: "-1",
        cidrBlocks: ["0.0.0.0/0"],
    }],
    tags: { ...defaultTags, Name: `${projectName}-db-sg` },
});

// ---------------------------------------------------------------------------
// IAM (EC2 Instance Profile with SSM access)
// ---------------------------------------------------------------------------

const appRole = new aws.iam.Role("app", {
    name: `${projectName}-app-role`,
    assumeRolePolicy: JSON.stringify({
        Version: "2012-10-17",
        Statement: [{
            Action: "sts:AssumeRole",
            Effect: "Allow",
            Principal: { Service: "ec2.amazonaws.com" },
        }],
    }),
    tags: { ...defaultTags, Name: `${projectName}-app-role` },
});

const ssmAttachment = new aws.iam.RolePolicyAttachment("ssm", {
    role: appRole.name,
    policyArn: "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
});

const appInstanceProfile = new aws.iam.InstanceProfile("app", {
    name: `${projectName}-app-profile`,
    role: appRole.name,
    tags: { ...defaultTags, Name: `${projectName}-app-profile` },
});

// ---------------------------------------------------------------------------
// S3 Bucket (application assets)
// ---------------------------------------------------------------------------

const assetsBucket = new aws.s3.BucketV2("assets", {
    bucketPrefix: `${projectName}-assets-`,
    tags: { ...defaultTags, Name: `${projectName}-assets` },
});

const assetsVersioning = new aws.s3.BucketVersioningV2("assets", {
    bucket: assetsBucket.id,
    versioningConfiguration: {
        status: "Enabled",
    },
});

const assetsEncryption = new aws.s3.BucketServerSideEncryptionConfigurationV2("assets", {
    bucket: assetsBucket.id,
    rules: [{
        applyServerSideEncryptionByDefault: {
            sseAlgorithm: "AES256",
        },
    }],
});

const assetsPublicAccessBlock = new aws.s3.BucketPublicAccessBlock("assets", {
    bucket: assetsBucket.id,
    blockPublicAcls: true,
    blockPublicPolicy: true,
    ignorePublicAcls: true,
    restrictPublicBuckets: true,
});

// ---------------------------------------------------------------------------
// EC2 Instance
// ---------------------------------------------------------------------------

const appInstance = new aws.ec2.Instance("app", {
    ami: amazonLinuxAmi.then(ami => ami.id),
    instanceType: instanceType,
    subnetId: privateSubnets[0].id,
    vpcSecurityGroupIds: [appSg.id],
    iamInstanceProfile: appInstanceProfile.name,
    userData: `#!/bin/bash
dnf install -y httpd
systemctl start httpd
systemctl enable httpd
echo "<h1>Hello from ${projectName}</h1>" > /var/www/html/index.html
`,
    tags: { ...defaultTags, Name: `${projectName}-app` },
});

// ---------------------------------------------------------------------------
// Application Load Balancer
// ---------------------------------------------------------------------------

const alb = new aws.lb.LoadBalancer("main", {
    name: `${projectName}-alb`,
    internal: false,
    loadBalancerType: "application",
    securityGroups: [albSg.id],
    subnets: publicSubnets.map(s => s.id),
    tags: { ...defaultTags, Name: `${projectName}-alb` },
});

const targetGroup = new aws.lb.TargetGroup("app", {
    name: `${projectName}-tg`,
    port: 80,
    protocol: "HTTP",
    vpcId: vpc.id,
    healthCheck: {
        path: "/",
        healthyThreshold: 2,
        unhealthyThreshold: 3,
        timeout: 5,
        interval: 30,
    },
    tags: { ...defaultTags, Name: `${projectName}-tg` },
});

const httpListener = new aws.lb.Listener("http", {
    loadBalancerArn: alb.arn,
    port: 80,
    protocol: "HTTP",
    defaultActions: [{
        type: "forward",
        targetGroupArn: targetGroup.arn,
    }],
    tags: { ...defaultTags, Name: `${projectName}-listener` },
});

const tgAttachment = new aws.lb.TargetGroupAttachment("app", {
    targetGroupArn: targetGroup.arn,
    targetId: appInstance.id,
    port: 80,
});

// ---------------------------------------------------------------------------
// RDS (MySQL)
// ---------------------------------------------------------------------------

const dbSubnetGroup = new aws.rds.SubnetGroup("main", {
    name: `${projectName}-db-subnets`,
    subnetIds: privateSubnets.map(s => s.id),
    tags: { ...defaultTags, Name: `${projectName}-db-subnets` },
});

const dbInstance = new aws.rds.Instance("main", {
    identifier: `${projectName}-db`,
    engine: "mysql",
    engineVersion: "8.0",
    instanceClass: "db.t3.micro",
    allocatedStorage: 20,
    maxAllocatedStorage: 50,
    storageEncrypted: true,
    dbName: "appdb",
    username: dbUsername,
    password: dbPassword,
    dbSubnetGroupName: dbSubnetGroup.name,
    vpcSecurityGroupIds: [dbSg.id],
    backupRetentionPeriod: 7,
    skipFinalSnapshot: true,
    multiAz: false,
    tags: { ...defaultTags, Name: `${projectName}-db` },
});

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------

export const vpcId = vpc.id;
export const albDnsName = alb.dnsName;
export const rdsEndpoint = dbInstance.endpoint;
export const s3BucketName = assetsBucket.id;
export const appInstanceId = appInstance.id;

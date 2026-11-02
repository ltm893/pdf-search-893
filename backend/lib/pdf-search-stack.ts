// backend/lib/pdf-search-stack.ts
import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as apigateway from "aws-cdk-lib/aws-apigateway";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as sns from "aws-cdk-lib/aws-sns";
import * as snsSub from "aws-cdk-lib/aws-sns-subscriptions";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as cr from "aws-cdk-lib/custom-resources";
import * as path from "path";

export interface PdfSearchConfig {
  id: string;
  awsRegion: string;
  userPoolId: string;
  docsBucket: string;
}

export interface PdfSearchStackProps extends cdk.StackProps {
  config: PdfSearchConfig;
  pdfSearchClientId?: string;
  pdfSearchApiLogicalId?: string;
}

const CORS_EXPOSE = ["ETag", "Content-Length", "Content-Type", "Accept-Ranges", "Content-Range"];

function applyImportedBucketCors(
  scope: Construct,
  id: string,
  bucketName: string,
  methods: string[],
) {
  const bucketArn = `arn:aws:s3:::${bucketName}`;
  const parameters = {
    Bucket: bucketName,
    CORSConfiguration: {
      CORSRules: [{
        AllowedOrigins: ["*"],
        AllowedMethods: methods,
        AllowedHeaders: ["*"],
        ExposeHeaders: CORS_EXPOSE,
        MaxAgeSeconds: 3600,
      }],
    },
  };
  new cr.AwsCustomResource(scope, id, {
    onCreate: {
      service: "S3",
      action: "putBucketCors",
      parameters,
      physicalResourceId: cr.PhysicalResourceId.of(`${bucketName}-cors`),
    },
    onUpdate: {
      service: "S3",
      action: "putBucketCors",
      parameters,
      physicalResourceId: cr.PhysicalResourceId.of(`${bucketName}-cors`),
    },
    policy: cr.AwsCustomResourcePolicy.fromStatements([
      new iam.PolicyStatement({
        actions: ["s3:PutBucketCORS"],
        resources: [bucketArn],
      }),
    ]),
  });
}

export class PdfSearchStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: PdfSearchStackProps) {
    super(scope, id, props);

    const { config, pdfSearchClientId, pdfSearchApiLogicalId } = props;

    const userPool = cognito.UserPool.fromUserPoolId(this, "UserPool", config.userPoolId);
    s3.Bucket.fromBucketName(this, "DocsBucket", config.docsBucket);
    const bucketArn = `arn:aws:s3:::${config.docsBucket}`;

    const extractsBucket = new s3.Bucket(this, "ExtractsBucket", {
      bucketName: `${config.id}-ancestry-extracts`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      autoDeleteObjects: false,
      lifecycleRules: [{
        // Same 7-day lifetime as EXTRACT_TTL_SECONDS in lambda/uploadApi/keys.mjs.
        expiration: cdk.Duration.days(7),
      }],
      cors: [{
        allowedOrigins: ["*"],
        allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD, s3.HttpMethods.PUT],
        allowedHeaders: ["*"],
        exposedHeaders: CORS_EXPOSE,
        maxAge: 3600,
      }],
    });

    let appClientId: string;
    if (pdfSearchClientId) {
      appClientId = pdfSearchClientId;
    } else {
      const appClient = userPool.addClient("PdfSearchAppClient", {
        userPoolClientName: `${config.id}-pdf-search-client`,
        authFlows: {
          userPassword: true,
          userSrp: true,
          adminUserPassword: true,
        },
        preventUserExistenceErrors: true,
      });
      appClientId = appClient.userPoolClientId;
    }

    const table = new dynamodb.Table(this, "IndexTable", {
      tableName: `${config.id}-pdf-search-index`,
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: false },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const textractTopic = new sns.Topic(this, "TextractComplete", {
      topicName: `${config.id}-pdf-search-textract`,
    });

    const textractPublishRole = new iam.Role(this, "TextractPublishRole", {
      assumedBy: new iam.ServicePrincipal("textract.amazonaws.com"),
      description: "Allows Textract to publish job-complete notifications",
    });
    textractTopic.grantPublish(textractPublishRole);

    const startOcrFn = new lambda.Function(this, "StartOcr", {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: "handler.handler",
      code: lambda.Code.fromAsset(path.join(__dirname, "../lambda/startOcr")),
      timeout: cdk.Duration.seconds(30),
      memorySize: 256,
      environment: {
        DOCS_BUCKET: config.docsBucket,
        TEXTRACT_TOPIC_ARN: textractTopic.topicArn,
        TEXTRACT_ROLE_ARN: textractPublishRole.roleArn,
        INDEX_TABLE: table.tableName,
      },
    });
    startOcrFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ["textract:StartDocumentTextDetection"],
      resources: ["*"],
    }));
    startOcrFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ["iam:PassRole"],
      resources: [textractPublishRole.roleArn],
    }));
    startOcrFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ["s3:GetObject", "s3:DeleteObject", "s3:ListBucket"],
      resources: [bucketArn, `${bucketArn}/*`],
    }));
    table.grantReadWriteData(startOcrFn);

    const indexOcrFn = new lambda.Function(this, "IndexOcr", {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: "handler.handler",
      code: lambda.Code.fromAsset(path.join(__dirname, "../lambda/indexOcr")),
      timeout: cdk.Duration.minutes(10),
      memorySize: 1024,
      environment: {
        INDEX_TABLE: table.tableName,
        DOCS_BUCKET: config.docsBucket,
        BEDROCK_MODEL_ID: "amazon.nova-lite-v1:0",
        BEDROCK_FALLBACK_MODEL_ID: "amazon.nova-lite-v1:0",
      },
    });
    indexOcrFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ["textract:GetDocumentTextDetection"],
      resources: ["*"],
    }));
    indexOcrFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ["bedrock:InvokeModel"],
      resources: ["*"],
    }));
    indexOcrFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ["s3:GetObject", "s3:DeleteObject"],
      resources: [`${bucketArn}/*`],
    }));
    indexOcrFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ["s3:ListBucket"],
      resources: [bucketArn],
    }));
    table.grantReadWriteData(indexOcrFn);
    textractTopic.addSubscription(new snsSub.LambdaSubscription(indexOcrFn));

    applyImportedBucketCors(this, "DocsBucketCors", config.docsBucket, ["GET", "HEAD", "PUT", "POST"]);

    new events.Rule(this, "PdfUploaded", {
      eventPattern: {
        source: ["aws.s3"],
        detailType: ["Object Created"],
        detail: {
          bucket: { name: [config.docsBucket] },
        },
      },
      targets: [new targets.LambdaFunction(startOcrFn)],
    });

    const unindexFn = new lambda.Function(this, "Unindex", {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: "handler.handler",
      code: lambda.Code.fromAsset(path.join(__dirname, "../lambda/unindex")),
      timeout: cdk.Duration.seconds(60),
      memorySize: 256,
      environment: {
        DOCS_BUCKET: config.docsBucket,
        INDEX_TABLE: table.tableName,
      },
    });
    table.grantReadWriteData(unindexFn);
    unindexFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ["s3:GetObject"],
      resources: [`${bucketArn}/*`],
    }));
    unindexFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ["s3:ListBucket"],
      resources: [bucketArn],
    }));
    new events.Rule(this, "PdfDeleted", {
      eventPattern: {
        source: ["aws.s3"],
        detailType: ["Object Deleted"],
        detail: {
          bucket: { name: [config.docsBucket] },
        },
      },
      targets: [new targets.LambdaFunction(unindexFn)],
    });

    new cr.AwsCustomResource(this, "EnableBucketEventBridge", {
      onCreate: {
        service: "S3",
        action: "putBucketNotificationConfiguration",
        parameters: {
          Bucket: config.docsBucket,
          NotificationConfiguration: { EventBridgeConfiguration: {} },
        },
        physicalResourceId: cr.PhysicalResourceId.of(`${config.docsBucket}-eventbridge`),
      },
      onUpdate: {
        service: "S3",
        action: "putBucketNotificationConfiguration",
        parameters: {
          Bucket: config.docsBucket,
          NotificationConfiguration: { EventBridgeConfiguration: {} },
        },
        physicalResourceId: cr.PhysicalResourceId.of(`${config.docsBucket}-eventbridge`),
      },
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: ["s3:PutBucketNotification"],
          resources: [bucketArn],
        }),
      ]),
    });

    const apiFn = new lambda.Function(this, "SearchApi", {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: "handler.handler",
      code: lambda.Code.fromAsset(path.join(__dirname, "../lambda/searchApi")),
      timeout: cdk.Duration.seconds(29),
      memorySize: 512,
      environment: {
        DOCS_BUCKET: config.docsBucket,
        INDEX_TABLE: table.tableName,
      },
    });
    table.grantReadData(apiFn);
    apiFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ["s3:GetObject"],
      resources: [`${bucketArn}/*`],
    }));

    const uploadFn = new lambda.Function(this, "UploadApi", {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: "handler.handler",
      code: lambda.Code.fromAsset(path.join(__dirname, "../lambda/uploadApi")),
      timeout: cdk.Duration.seconds(29),
      memorySize: 256,
      environment: {
        DOCS_BUCKET: config.docsBucket,
        EXTRACTS_BUCKET: extractsBucket.bucketName,
        START_OCR_FUNCTION_NAME: startOcrFn.functionName,
      },
    });
    startOcrFn.grantInvoke(uploadFn);
    uploadFn.addToRolePolicy(new iam.PolicyStatement({
      actions: [
        "s3:PutObject",
        "s3:DeleteObject",
        "s3:AbortMultipartUpload",
        "s3:ListMultipartUploadParts",
      ],
      resources: [`${bucketArn}/*`, extractsBucket.arnForObjects("*")],
    }));
    uploadFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ["s3:GetObject"],
      resources: [extractsBucket.arnForObjects("*")],
    }));
    uploadFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ["s3:ListBucket"],
      resources: [extractsBucket.bucketArn],
    }));

    const api = new apigateway.RestApi(this, "PdfSearchApi", {
      restApiName: `${config.id}-pdf-search-api`,
      defaultCorsPreflightOptions: {
        allowOrigins: apigateway.Cors.ALL_ORIGINS,
        allowMethods: apigateway.Cors.ALL_METHODS,
        allowHeaders: ["Authorization", "Content-Type"],
      },
    });
    api.addGatewayResponse("Default4XX", {
      type: apigateway.ResponseType.DEFAULT_4XX,
      responseHeaders: {
        "Access-Control-Allow-Origin": "'*'",
        "Access-Control-Allow-Headers": "'Authorization,Content-Type'",
      },
    });
    api.addGatewayResponse("Default5XX", {
      type: apigateway.ResponseType.DEFAULT_5XX,
      responseHeaders: {
        "Access-Control-Allow-Origin": "'*'",
        "Access-Control-Allow-Headers": "'Authorization,Content-Type'",
      },
    });

    if (pdfSearchApiLogicalId) {
      const cfnApi = api.node.defaultChild as cdk.CfnResource;
      cfnApi.overrideLogicalId(pdfSearchApiLogicalId);
    }

    const authorizer = new apigateway.CognitoUserPoolsAuthorizer(this, "PdfSearchAuthorizer", {
      cognitoUserPools: [userPool],
    });
    const authOptions: apigateway.MethodOptions = {
      authorizer,
      authorizationType: apigateway.AuthorizationType.COGNITO,
    };

    const searchIntegration = new apigateway.LambdaIntegration(apiFn);
    const uploadIntegration = new apigateway.LambdaIntegration(uploadFn);

    api.root.addResource("search").addMethod("GET", searchIntegration, authOptions);
    api.root.addResource("documents").addMethod("GET", searchIntegration, authOptions);
    api.root.addResource("suggest").addMethod("GET", searchIntegration, authOptions);

    const extracts = api.root.addResource("extracts");
    extracts.addMethod("POST", uploadIntegration, authOptions);
    extracts.addMethod("GET", uploadIntegration, authOptions);
    extracts.addMethod("DELETE", uploadIntegration, authOptions);
    const uploads = api.root.addResource("uploads");
    uploads.addMethod("POST", uploadIntegration, authOptions);
    uploads.addMethod("DELETE", uploadIntegration, authOptions);
    uploads.addResource("parts").addMethod("POST", uploadIntegration, authOptions);
    uploads.addResource("complete").addMethod("POST", uploadIntegration, authOptions);
    uploads.addResource("estimate").addMethod("POST", uploadIntegration, authOptions);
    uploads.addResource("ocr").addMethod("POST", uploadIntegration, authOptions);
    uploads.addResource("abort").addMethod("POST", uploadIntegration, authOptions);

    new cdk.CfnOutput(this, "PdfSearchApiUrl", { value: api.url });
    new cdk.CfnOutput(this, "PdfSearchApiId", { value: api.restApiId });
    new cdk.CfnOutput(this, "PdfSearchUserPoolId", { value: userPool.userPoolId });
    new cdk.CfnOutput(this, "PdfSearchAppClientId", { value: appClientId });
    new cdk.CfnOutput(this, "PdfSearchDocsBucket", { value: config.docsBucket });
    new cdk.CfnOutput(this, "PdfSearchExtractsBucket", { value: extractsBucket.bucketName });
    new cdk.CfnOutput(this, "PdfSearchIndexTable", { value: table.tableName });
    new cdk.CfnOutput(this, "StartOcrFunctionName", { value: startOcrFn.functionName });
    new cdk.CfnOutput(this, "UnindexFunctionName", { value: unindexFn.functionName });
  }
}

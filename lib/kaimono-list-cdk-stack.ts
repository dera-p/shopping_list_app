import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3Deployment from 'aws-cdk-lib/aws-s3-deployment';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs'


export class KaimonoListCdkStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // 1. 静的ウェブサイトホスティング用のS3バケットを作成
    const websiteBucket = new s3.Bucket(this, 'WebsiteBucket', {
      bucketName: `kaimono-list-frontend-${cdk.Stack.of(this).account}`, // ユニークなバケット名
      removalPolicy: cdk.RemovalPolicy.DESTROY, // スタック削除時にバケットも削除 (開発用、本番ではRETAINが推奨)
      autoDeleteObjects: true, // スタック削除時にバケット内のオブジェクトも削除 (開発用)
      publicReadAccess: false, // CloudFront経由でアクセスするため、直接パブリックアクセスは不要
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, // S3バケットへの直接的なパブリックアクセスをブロック
    });

    // 2. CloudFront OAI (Origin Access Identity) を作成
    //    これにより、CloudFrontのみがS3バケットにアクセスできるようになる
    const cloudfrontOAI = new cloudfront.OriginAccessIdentity(this, 'CloudFrontOAI');
    websiteBucket.grantRead(cloudfrontOAI); // OAIにS3バケットの読み取り権限を付与

    // 3. CloudFrontディストリビューションを作成
    const websiteOrigin = new origins.S3Origin(websiteBucket, {
      originAccessIdentity: cloudfrontOAI, // OAIを使ってS3にアクセス
    });

    const distribution = new cloudfront.Distribution(this, 'CloudFrontDistribution', {
      defaultRootObject: 'index.html', // ルートパスにアクセスしたときに表示されるファイル
      defaultBehavior: {
        origin: websiteOrigin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS, // HTTPアクセスをHTTPSにリダイレクト
        // index.html 等は常に最新を配信するためエッジキャッシュを無効化
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      },
      additionalBehaviors: {
        // ハッシュ付き静的アセット（JS/CSS）は CloudFront で最適キャッシュ
        'assets/*': {
          origin: websiteOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        },
      },
      errorResponses: [
        {
          httpStatus: 403, // 403エラーを
          responseHttpStatus: 200, // 200 OKとして
          responsePagePath: '/index.html', // index.htmlにリダイレクト (SPA対応)
        },
        {
          httpStatus: 404, // 404エラーも
          responseHttpStatus: 200, // 200 OKとして
          responsePagePath: '/index.html', // index.htmlにリダイレクト (SPA対応)
        }
      ]
    });

    // 4a. ハッシュ付き静的アセット (assets/*) を長期キャッシュでデプロイ（旧アセット参照を壊さないよう prune: false）
    const deployAssets = new s3Deployment.BucketDeployment(this, 'DeployWebsiteAssets', {
      sources: [s3Deployment.Source.asset('./frontend/dist/assets')],
      destinationBucket: websiteBucket,
      destinationKeyPrefix: 'assets',
      prune: false,
      cacheControl: [
        s3Deployment.CacheControl.setPublic(),
        s3Deployment.CacheControl.maxAge(cdk.Duration.days(365)),
        s3Deployment.CacheControl.immutable(),
      ],
    });

    // 4b. index.html 等をブラウザキャッシュ無効設定でデプロイし、完了後に CloudFront キャッシュを自動無効化
    const deployWebsite = new s3Deployment.BucketDeployment(this, 'DeployWebsite', {
      sources: [
        s3Deployment.Source.asset('./frontend/dist', {
          exclude: ['assets', 'assets/**'],
        }),
      ],
      destinationBucket: websiteBucket,
      prune: false,
      cacheControl: [
        s3Deployment.CacheControl.noCache(),
        s3Deployment.CacheControl.noStore(),
        s3Deployment.CacheControl.mustRevalidate(),
      ],
      distribution: distribution, // デプロイ時に CloudFront キャッシュを自動削除
      distributionPaths: ['/*'], // 全パスのキャッシュを無効化
    });
    // 新しい JS/CSS アセットを先に配置してから index.html 更新と CloudFront 無効化を実行
    deployWebsite.node.addDependency(deployAssets);

    // 5. CloudFrontのURLとディストリビューションIDをCDKの出力として表示
    new cdk.CfnOutput(this, 'CloudFrontUrl', {
      value: distribution.distributionDomainName,
      description: 'The CloudFront distribution URL',
    });
    new cdk.CfnOutput(this, 'CloudFrontDistributionId', {
      value: distribution.distributionId,
      description: 'The CloudFront distribution ID',
    });

    // 6. DynamoDBテーブルを作成
    // 買い物リストのデータ構造を考慮してテーブルを設計します。
    // 例: リスト自体を識別するID (listId) と、リスト内の各項目を識別するID (itemId) を使います。
    // listId をパーティションキー、itemId をソートキーとすることで、
    // 特定のリストの全項目を効率的に取得できるようになります。
    const shoppingListTable = new dynamodb.Table(this, 'ShoppingListTable', {
      tableName: 'KaimonoList', // テーブル名
      partitionKey: { name: 'listId', type: dynamodb.AttributeType.STRING }, // パーティションキー
      sortKey: { name: 'itemId', type: dynamodb.AttributeType.STRING }, // ソートキー
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST, // オンデマンドキャパシティ (コスト効率が良い)
      timeToLiveAttribute: 'expiresAt', // 画像ライブラリメタデータ（180日）等の自動削除用 TTL
      removalPolicy: cdk.RemovalPolicy.DESTROY, // スタック削除時にテーブルも削除 (開発用、本番ではRETAIN推奨)
    });

    // 6b. 商品画像添付用の専用プライベート S3 バケット（180日ライフサイクル自動削除・Public 禁止）
    const imagesBucket = new s3.Bucket(this, 'ImagesBucket', {
      bucketName: `kaimono-list-images-${cdk.Stack.of(this).account}`,
      publicReadAccess: false,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: 'ExpireUploadedImagesAfter180Days',
          prefix: 'images/',
          expiration: cdk.Duration.days(180),
          enabled: true,
        },
        {
          id: 'AbortIncompleteMultipartUploads',
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
          enabled: true,
        },
      ],
      cors: [
        {
          allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.GET, s3.HttpMethods.HEAD],
          allowedOrigins: [
            `https://${distribution.distributionDomainName}`,
            'http://localhost:5173',
          ],
          allowedHeaders: ['Content-Type'],
          exposedHeaders: ['ETag'],
          maxAge: 3600,
        },
      ],
    });

    new cdk.CfnOutput(this, 'ImagesBucketName', {
      value: imagesBucket.bucketName,
      description: 'The private S3 bucket name for attached shopping list images',
    });

    // 7. DynamoDBテーブル名をCDKの出力として表示
    new cdk.CfnOutput(this, 'DynamoDbTableName', {
      value: shoppingListTable.tableName,
      description: 'The name of the DynamoDB table for shopping lists',
    });

    // 8. Lambda関数を作成
    const apiLambda = new NodejsFunction(this, 'KaimonoListApiLambda', {
      functionName: 'KaimonoListApiHandler',
      entry: 'lambda/index.ts', // Lambda関数のソースコードのパス
      handler: 'handler', // Lambda関数でエクスポートしているハンドラー名
      runtime: lambda.Runtime.NODEJS_18_X, // Node.jsのランタイムバージョン
      environment: {
        TABLE_NAME: shoppingListTable.tableName, // 環境変数でDynamoDBテーブル名を渡す
        IMAGES_BUCKET_NAME: imagesBucket.bucketName, // 画像保存用プライベートS3バケット名
        APP_URL: `https://${distribution.distributionDomainName}`, // LINE 通知文面に載せるアプリ URL
        GITHUB_REPO: 'dera-p/shopping_list_app', // 改善提案Issueの作成先リポジトリ
        SSM_GITHUB_TOKEN_PARAM: '/kaimono-list/github-issue-token',
        SSM_ALLOWED_USERS_PARAM: '/kaimono-list/allowed-feedback-user-ids',
        SSM_LINE_TOKEN_PARAM: '/kaimono-list/line-channel-access-token',
      },
      bundling: { // esbuildの設定（@aws-sdk/s3-request-presigner 含め一貫バージョンでバンドル）
        externalModules: [],
      },
      memorySize: 256,
      timeout: cdk.Duration.seconds(15),
    });

    // 9. Lambda関数にDynamoDB・画像S3（images/*限定）・最小限のSSM読み取り権限を付与
    shoppingListTable.grantReadWriteData(apiLambda);
    imagesBucket.grantReadWrite(apiLambda, 'images/*');
    imagesBucket.grantDelete(apiLambda, 'images/*');
    apiLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['ssm:GetParameter'],
        resources: [
          `arn:aws:ssm:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:parameter/kaimono-list/github-issue-token`,
          `arn:aws:ssm:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:parameter/kaimono-list/allowed-feedback-user-ids`,
          `arn:aws:ssm:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:parameter/kaimono-list/line-channel-access-token`,
        ],
      })
    );

    // 9b. 3分おきに通知キューをまとめて LINE 送信する EventBridge スケジュールルール
    const notificationScheduleRule = new events.Rule(this, 'LineNotificationScheduleRule', {
      ruleName: 'KaimonoListLineNotificationFlush',
      description: 'Periodically flush batched shopping list LINE notifications',
      schedule: events.Schedule.rate(cdk.Duration.minutes(3)),
    });
    notificationScheduleRule.addTarget(
      new targets.LambdaFunction(apiLambda, {
        event: events.RuleTargetInput.fromObject({
          source: 'kaimono-list.notifications',
          action: 'flush',
        }),
      })
    );

    // 10. API Gatewayを作成
    const api = new apigw.RestApi(this, 'KaimonoListApi', {
      restApiName: 'KaimonoListService',
      description: 'API for Kaimono List App',
      deployOptions: {
        stageName: 'prod', // デプロイステージ名
      },
    });

    // 11. API GatewayのパスとLambda関数を紐付け
    // /lists/{listId}
    const listsResource = api.root.addResource('lists');
    listsResource.addMethod('OPTIONS', new apigw.LambdaIntegration(apiLambda));
    const listIdResource = listsResource.addResource('{listId}');
    listIdResource.addMethod('OPTIONS', new apigw.LambdaIntegration(apiLambda));
    listIdResource.addMethod('GET', new apigw.LambdaIntegration(apiLambda)); // GET /lists/{listId}

    // /lists/{listId}/items
    const itemsResource = listIdResource.addResource('items');
    itemsResource.addMethod('OPTIONS', new apigw.LambdaIntegration(apiLambda));
    itemsResource.addMethod('POST', new apigw.LambdaIntegration(apiLambda)); // POST /lists/{listId}/items

    // /lists/{listId}/items/{itemId}
    const itemIdResource = itemsResource.addResource('{itemId}');
    itemIdResource.addMethod('OPTIONS', new apigw.LambdaIntegration(apiLambda));
    itemIdResource.addMethod('GET', new apigw.LambdaIntegration(apiLambda)); // GET /lists/{listId}/items/{itemId}
    itemIdResource.addMethod('PUT', new apigw.LambdaIntegration(apiLambda)); // PUT /lists/{listId}/items/{itemId}
    itemIdResource.addMethod('DELETE', new apigw.LambdaIntegration(apiLambda)); // DELETE /lists/{listId}/items/{itemId}

    // /feedback（アプリ内改善提案フォーム → GitHub Issue 自動作成）
    const feedbackResource = api.root.addResource('feedback');
    feedbackResource.addMethod('OPTIONS', new apigw.LambdaIntegration(apiLambda));
    feedbackResource.addMethod('POST', new apigw.LambdaIntegration(apiLambda));

    // /images（家族限定・180日保存の画像添付＆過去ライブラリ API）
    const imagesResource = api.root.addResource('images');
    imagesResource.addMethod('OPTIONS', new apigw.LambdaIntegration(apiLambda));
    imagesResource.addMethod('GET', new apigw.LambdaIntegration(apiLambda));

    const imagesUploadUrlResource = imagesResource.addResource('upload-url');
    imagesUploadUrlResource.addMethod('OPTIONS', new apigw.LambdaIntegration(apiLambda));
    imagesUploadUrlResource.addMethod('POST', new apigw.LambdaIntegration(apiLambda));

    const imageIdResource = imagesResource.addResource('{imageId}');
    imageIdResource.addMethod('OPTIONS', new apigw.LambdaIntegration(apiLambda));
    imageIdResource.addMethod('DELETE', new apigw.LambdaIntegration(apiLambda));

    const imageConfirmResource = imageIdResource.addResource('confirm');
    imageConfirmResource.addMethod('OPTIONS', new apigw.LambdaIntegration(apiLambda));
    imageConfirmResource.addMethod('POST', new apigw.LambdaIntegration(apiLambda));


    // 12. API GatewayのURLをCDKの出力として表示
    new cdk.CfnOutput(this, 'ApiGatewayUrl', {
      value: api.url,
      description: 'The URL of the API Gateway',
    });

    // 13. GitHub Actions OIDCプロバイダーとデプロイ用IAMロールを作成
    const githubOidcProvider = new iam.OpenIdConnectProvider(this, 'GitHubOidcProvider', {
      url: 'https://token.actions.githubusercontent.com',
      clientIds: ['sts.amazonaws.com'],
    });

    const githubDeployRole = new iam.Role(this, 'GitHubActionsDeployRole', {
      roleName: 'KaimonoListGitHubActionsDeployRole',
      description: 'OIDC role for deploying AWS CDK from GitHub Actions',
      maxSessionDuration: cdk.Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(githubOidcProvider.openIdConnectProviderArn, {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          // master ブランチからの実行のみを許可
          'token.actions.githubusercontent.com:sub': 'repo:dera-p/shopping_list_app:ref:refs/heads/master',
        },
      }),
    });

    // CDK Bootstrap ロールの引き受け権限（最小権限）を付与
    githubDeployRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['sts:AssumeRole'],
        resources: [
          `arn:aws:iam::${cdk.Stack.of(this).account}:role/cdk-hnb659fds-deploy-role-${cdk.Stack.of(this).account}-${cdk.Stack.of(this).region}`,
          `arn:aws:iam::${cdk.Stack.of(this).account}:role/cdk-hnb659fds-file-publishing-role-${cdk.Stack.of(this).account}-${cdk.Stack.of(this).region}`,
          `arn:aws:iam::${cdk.Stack.of(this).account}:role/cdk-hnb659fds-image-publishing-role-${cdk.Stack.of(this).account}-${cdk.Stack.of(this).region}`,
          `arn:aws:iam::${cdk.Stack.of(this).account}:role/cdk-hnb659fds-lookup-role-${cdk.Stack.of(this).account}-${cdk.Stack.of(this).region}`,
        ],
      })
    );

    // CDK Bootstrap バージョン参照用の権限を付与
    githubDeployRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['ssm:GetParameter'],
        resources: [
          `arn:aws:ssm:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:parameter/cdk-bootstrap/hnb659fds/version`,
        ],
      })
    );

    new cdk.CfnOutput(this, 'GitHubActionsDeployRoleArn', {
      value: githubDeployRole.roleArn,
      description: 'IAM role ARN for GitHub Actions AWS_ROLE_ARN secret',
    });
  }
}

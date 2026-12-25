import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { KaimonoListCdkStack } from '../lib/kaimono-list-cdk-stack.js';

describe('KaimonoListCdkStack', () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new KaimonoListCdkStack(app, 'TestKaimonoListCdkStack');
    template = Template.fromStack(stack);
  });

  test('DynamoDB テーブル KaimonoList が期待通りのキー構成で作成されること', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'KaimonoList',
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [
        { AttributeName: 'listId', KeyType: 'HASH' },
        { AttributeName: 'itemId', KeyType: 'RANGE' },
      ],
    });
  });

  test('API 用 Lambda 関数がテーブル名を環境変数として持つこと', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'KaimonoListApiHandler',
      Environment: {
        Variables: {
          TABLE_NAME: Match.anyValue(),
        },
      },
    });
  });

  test('フロントエンド用 S3 バケットのパブリックアクセスが全面ブロックされていること', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
  });

  test('API Gateway が prod ステージで構成されていること', () => {
    template.hasResourceProperties('AWS::ApiGateway::RestApi', {
      Name: 'KaimonoListService',
    });
    template.hasResourceProperties('AWS::ApiGateway::Stage', {
      StageName: 'prod',
    });
  });

  test('GitHub Actions OIDC デプロイロールが master ブランチ限定で作成されること', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'KaimonoListGitHubActionsDeployRole',
      Description: Match.stringLikeRegexp('^[\\x20-\\x7E]+$'),
      AssumeRolePolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'sts:AssumeRoleWithWebIdentity',
            Effect: 'Allow',
            Condition: {
              StringEquals: {
                'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
                'token.actions.githubusercontent.com:sub':
                  'repo:dera-p/shopping_list_app:ref:refs/heads/master',
              },
            },
          }),
        ]),
      },
    });
  });

  test('CloudFront が index.html 非キャッシュ・assets/* 最適キャッシュで構成され、デプロイ時にキャッシュ無効化されること', () => {
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: {
        DefaultCacheBehavior: Match.objectLike({
          CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad', // Managed-CachingDisabled
        }),
        CacheBehaviors: Match.arrayWith([
          Match.objectLike({
            PathPattern: 'assets/*',
            CachePolicyId: '658327ea-f89d-4fab-a63d-7e88639e58f6', // Managed-CachingOptimized
          }),
        ]),
      },
    });

    // index.html デプロイ: ブラウザキャッシュ無効 + CloudFront 全パス無効化
    template.hasResourceProperties('Custom::CDKBucketDeployment', {
      Prune: false,
      DistributionPaths: ['/*'],
      SystemMetadata: Match.objectLike({
        'cache-control': 'no-cache, no-store, must-revalidate',
      }),
    });

    // assets/* デプロイ: 長期キャッシュ + 旧アセット保持（prune: false）
    template.hasResourceProperties('Custom::CDKBucketDeployment', {
      DestinationBucketKeyPrefix: 'assets',
      Prune: false,
      SystemMetadata: Match.objectLike({
        'cache-control': 'public, max-age=31536000, immutable',
      }),
    });

    // アセット配置完了後に index.html 更新・CloudFront 無効化が実行される依存順（DependsOn）を検証
    const deployments = template.findResources('Custom::CDKBucketDeployment');
    const assetsEntry = Object.entries(deployments).find(
      ([, resource]) => resource.Properties?.DestinationBucketKeyPrefix === 'assets'
    );
    const htmlEntry = Object.entries(deployments).find(
      ([, resource]) => Array.isArray(resource.Properties?.DistributionPaths)
    );
    expect(assetsEntry).toBeDefined();
    expect(htmlEntry).toBeDefined();
    const assetsLogicalId = assetsEntry![0];
    const htmlDependsOn = htmlEntry![1].DependsOn;
    const dependsOnList = Array.isArray(htmlDependsOn) ? htmlDependsOn : [htmlDependsOn];
    expect(dependsOnList).toContain(assetsLogicalId);
  });

  test('改善提案用 /feedback エンドポイントと最小権限の SSM 読み取りポリシーが構成されていること', () => {
    template.hasResourceProperties('AWS::ApiGateway::Resource', {
      PathPart: 'feedback',
    });

    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'KaimonoListApiHandler',
      Environment: {
        Variables: Match.objectLike({
          GITHUB_REPO: 'dera-p/shopping_list_app',
          SSM_GITHUB_TOKEN_PARAM: '/kaimono-list/github-issue-token',
          SSM_ALLOWED_USERS_PARAM: '/kaimono-list/allowed-feedback-user-ids',
        }),
      },
    });

    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'ssm:GetParameter',
            Effect: 'Allow',
            Resource: Match.arrayWith([
              Match.objectLike({
                'Fn::Join': Match.arrayWith([
                  Match.arrayWith([
                    Match.stringLikeRegexp(':parameter/kaimono-list/github-issue-token$'),
                  ]),
                ]),
              }),
              Match.objectLike({
                'Fn::Join': Match.arrayWith([
                  Match.arrayWith([
                    Match.stringLikeRegexp(':parameter/kaimono-list/allowed-feedback-user-ids$'),
                  ]),
                ]),
              }),
            ]),
          }),
        ]),
      },
    });
  });

  test('画像添付用プライベート S3 バケット（180日ライフサイクル・CORS）と DynamoDB TTL・/images API が構成されていること', () => {
    // DynamoDB TTL（expiresAt）が有効であること
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'KaimonoList',
      TimeToLiveSpecification: {
        AttributeName: 'expiresAt',
        Enabled: true,
      },
    });

    // 画像用プライベート S3 バケット（パブリック全面ブロック + 180日ライフサイクル + PUT CORS）
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({
            Id: 'ExpireUploadedImagesAfter180Days',
            Prefix: 'images/',
            ExpirationInDays: 180,
            Status: 'Enabled',
          }),
        ]),
      },
      CorsConfiguration: {
        CorsRules: Match.arrayWith([
          Match.objectLike({
            AllowedMethods: Match.arrayWith(['PUT', 'GET']),
            AllowedHeaders: ['Content-Type'],
          }),
        ]),
      },
    });

    // Lambda が画像用 S3 バケット名を環境変数に持つこと
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'KaimonoListApiHandler',
      Environment: {
        Variables: Match.objectLike({
          IMAGES_BUCKET_NAME: Match.anyValue(),
        }),
      },
    });

    // API Gateway に /images, /images/upload-url, /images/{imageId}/confirm が定義されていること
    template.hasResourceProperties('AWS::ApiGateway::Resource', { PathPart: 'images' });
    template.hasResourceProperties('AWS::ApiGateway::Resource', { PathPart: 'upload-url' });
    template.hasResourceProperties('AWS::ApiGateway::Resource', { PathPart: 'confirm' });
  });

  test('LINE まとめ通知用の EventBridge 3分ルールと SSM LINE トークン読み取り権限が構成されていること', () => {
    template.hasResourceProperties('AWS::Events::Rule', {
      Name: 'KaimonoListLineNotificationFlush',
      ScheduleExpression: 'rate(3 minutes)',
      State: 'ENABLED',
    });

    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'KaimonoListApiHandler',
      Environment: {
        Variables: Match.objectLike({
          SSM_LINE_TOKEN_PARAM: '/kaimono-list/line-channel-access-token',
          APP_URL: Match.anyValue(),
        }),
      },
    });

    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'ssm:GetParameter',
            Effect: 'Allow',
            Resource: Match.arrayWith([
              Match.objectLike({
                'Fn::Join': Match.arrayWith([
                  Match.arrayWith([
                    Match.stringLikeRegexp(':parameter/kaimono-list/line-channel-access-token$'),
                  ]),
                ]),
              }),
            ]),
          }),
        ]),
      },
    });
  });
});

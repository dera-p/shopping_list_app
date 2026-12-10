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
});

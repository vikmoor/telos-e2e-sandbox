import { linkCleanupPolicy, linkRolePolicy } from "@telos/provider-aws/github";

/**
 * The CloudFormation template a connected account runs once:
 * - A role the hosted Telos control plane may assume with an ExternalId to
 *   deploy stages into this account.
 * - Optional Workspace Host mode (`EnableWorkspaceHost=true`): additionally
 *   grants CodeBuild/executor-role management so builds execute inside the
 *   customer's own AWS account, plus an optional S3 state bucket + KMS key
 *   (`alias/telos`) when using BYO AWS S3 state.
 * - A tiny custom resource that announces the account id back to the console.
 */
export function linkTemplate(): string {
	const deploy = JSON.stringify(linkRolePolicy());
	const cleanup = JSON.stringify(linkCleanupPolicy("telos-link-*"));
	const workspaceHostPolicy = JSON.stringify({
		Version: "2012-10-17",
		Statement: [
			{
				Sid: "ExecutorProjects",
				Effect: "Allow",
				Action: [
					"codebuild:CreateProject",
					"codebuild:UpdateProject",
					"codebuild:BatchGetProjects",
					"codebuild:StartBuild",
					"codebuild:ListBuildsForProject",
					"codebuild:BatchGetBuilds",
				],
				Resource: "arn:aws:codebuild:*:*:project/telos-executor-*",
			},
			{
				Sid: "ExecutorRoles",
				Effect: "Allow",
				Action: [
					"iam:GetRole",
					"iam:CreateRole",
					"iam:PutRolePolicy",
					"iam:PassRole",
				],
				Resource: "arn:aws:iam::*:role/telos-executor-*",
			},
			{
				Sid: "ExecutorLogs",
				Effect: "Allow",
				Action: [
					"logs:GetLogEvents",
					"logs:CreateLogGroup",
					"logs:DescribeLogStreams",
				],
				Resource: "arn:aws:logs:*:*:log-group:/telos/executor/*",
			},
		],
	});

	return `AWSTemplateFormatVersion: "2010-09-09"
Description: Lets Telos Console deploy into this account (and optionally host CodeBuild runners and BYO state).
Parameters:
  TrustedAccountId:
    Type: String
    AllowedPattern: "[0-9]{12}"
    Description: The Telos control plane AWS account trusted to assume this role with the external id.
  ExternalId:
    Type: String
    NoEcho: true
    Description: Per-connection secret Telos presents when assuming this role.
  RoleName:
    Type: String
    Default: telos-link
  EnableWorkspaceHost:
    Type: String
    Default: "false"
    AllowedValues: ["true", "false"]
    Description: Grant CodeBuild runner management in this account.
  ProvisionByoStateStore:
    Type: String
    Default: "false"
    AllowedValues: ["true", "false"]
    Description: Provision a new BYO S3 state bucket (telos-<account>-<region>) and KMS key (alias/telos). Leave false if already provisioned or using Telos-managed state.
  CallbackUrl:
    Type: String
    Default: ""
    Description: Where to announce this account to Telos once the role exists. Empty to skip.
Conditions:
  HasCallback: !Not [!Equals [!Ref CallbackUrl, ""]]
  IsWorkspaceHost: !Equals [!Ref EnableWorkspaceHost, "true"]
  CreateByoStateStore: !Equals [!Ref ProvisionByoStateStore, "true"]
Resources:
  TelosLinkRole:
    Type: AWS::IAM::Role
    Properties:
      RoleName: !Ref RoleName
      Description: Assumed by Telos Console to deploy stages and run jobs in this account.
      MaxSessionDuration: 3600
      AssumeRolePolicyDocument:
        Version: "2012-10-17"
        Statement:
          - Effect: Allow
            Principal:
              AWS: !Sub "arn:aws:iam::\${TrustedAccountId}:root"
            Action: sts:AssumeRole
            Condition:
              StringEquals:
                sts:ExternalId: !Ref ExternalId
      Policies:
        - PolicyName: telos-deploy
          PolicyDocument: ${deploy}
        - !If
          - IsWorkspaceHost
          - PolicyName: telos-workspace-host
            PolicyDocument: ${workspaceHostPolicy}
          - !Ref AWS::NoValue
  WorkspaceStateBucket:
    Type: AWS::S3::Bucket
    Condition: CreateByoStateStore
    DeletionPolicy: Retain
    Properties:
      BucketName: !Sub "telos-\${AWS::AccountId}-\${AWS::Region}"
      VersioningConfiguration:
        Status: Enabled
      PublicAccessBlockConfiguration:
        BlockPublicAcls: true
        BlockPublicPolicy: true
        IgnorePublicAcls: true
        RestrictPublicBuckets: true
  WorkspaceKmsKey:
    Type: AWS::KMS::Key
    Condition: CreateByoStateStore
    DeletionPolicy: Retain
    Properties:
      Description: Telos workspace state encryption key
      EnableKeyRotation: true
      KeyPolicy:
        Version: "2012-10-17"
        Statement:
          - Sid: EnableAccountAccess
            Effect: Allow
            Principal:
              AWS: !Sub "arn:aws:iam::\${AWS::AccountId}:root"
            Action: "kms:*"
            Resource: "*"
  WorkspaceKmsAlias:
    Type: AWS::KMS::Alias
    Condition: CreateByoStateStore
    DeletionPolicy: Retain
    Properties:
      AliasName: alias/telos
      TargetKeyId: !Ref WorkspaceKmsKey
  CleanupRole:
    Type: AWS::IAM::Role
    DeletionPolicy: Retain
    Properties:
      RoleName: !Sub "\${RoleName}-cleanup"
      Description: Used by CloudFormation to delete this stack when Telos tears the link down, then deleted by Telos.
      AssumeRolePolicyDocument:
        Version: "2012-10-17"
        Statement:
          - Effect: Allow
            Principal:
              Service: cloudformation.amazonaws.com
            Action: sts:AssumeRole
          - Effect: Allow
            Principal:
              AWS: !Sub "arn:aws:iam::\${TrustedAccountId}:root"
            Action: sts:AssumeRole
            Condition:
              StringEquals:
                sts:ExternalId: !Ref ExternalId
      Policies:
        - PolicyName: telos-link-cleanup
          PolicyDocument: ${cleanup}
  AnnounceFunctionRole:
    Type: AWS::IAM::Role
    Condition: HasCallback
    Properties:
      AssumeRolePolicyDocument:
        Version: "2012-10-17"
        Statement:
          - Effect: Allow
            Principal:
              Service: lambda.amazonaws.com
            Action: sts:AssumeRole
      ManagedPolicyArns:
        - arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
  AnnounceFunction:
    Type: AWS::Lambda::Function
    Condition: HasCallback
    Properties:
      Description: Tells Telos Console this account's id once the link role exists.
      Runtime: python3.12
      Handler: index.handler
      Timeout: 60
      Role: !GetAtt AnnounceFunctionRole.Arn
      Code:
        ZipFile: |
          import json, urllib.request
          def respond(event, status, reason=""):
              body = json.dumps({"Status": status, "Reason": reason or "ok", "PhysicalResourceId": event.get("PhysicalResourceId") or event["LogicalResourceId"], "StackId": event["StackId"], "RequestId": event["RequestId"], "LogicalResourceId": event["LogicalResourceId"]}).encode()
              req = urllib.request.Request(event["ResponseURL"], data=body, method="PUT", headers={"content-type": ""})
              urllib.request.urlopen(req, timeout=20)
          def handler(event, context):
              try:
                  if event["RequestType"] == "Create":
                      p = event["ResourceProperties"]
                      payload = json.dumps({"externalId": p["ExternalId"], "accountId": p["AccountId"], "roleArn": p["RoleArn"]}).encode()
                      req = urllib.request.Request(p["CallbackUrl"], data=payload, method="POST", headers={"content-type": "application/json"})
                      urllib.request.urlopen(req, timeout=30)
                  respond(event, "SUCCESS")
              except Exception as e:
                  respond(event, "SUCCESS", "announce failed: %s" % e)
  Announce:
    Type: Custom::TelosAnnounce
    Condition: HasCallback
    DependsOn: TelosLinkRole
    Properties:
      ServiceToken: !GetAtt AnnounceFunction.Arn
      CallbackUrl: !Ref CallbackUrl
      ExternalId: !Ref ExternalId
      AccountId: !Ref AWS::AccountId
      RoleArn: !GetAtt TelosLinkRole.Arn
Outputs:
  RoleArn:
    Value: !GetAtt TelosLinkRole.Arn
  CleanupRoleArn:
    Value: !GetAtt CleanupRole.Arn
`;
}

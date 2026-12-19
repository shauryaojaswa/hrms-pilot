# ---------------------------------------------------------------------------
# Cognito
#
# The SPA is a public client (no secret, authorization code + PKCE). The API
# validates JWTs against the user pool's JWKS itself, so no identity pool is
# needed. The pool is created empty; users are invited by the app.
# ---------------------------------------------------------------------------

resource "aws_cognito_user_pool" "main" {
  name = "${local.name_prefix}-users"

  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]

  # Prod gets optional TOTP; dev/staging keep sign-in frictionless.
  mfa_configuration = local.is_prod ? "OPTIONAL" : "OFF"

  dynamic "software_token_mfa_configuration" {
    for_each = local.is_prod ? [1] : []
    content {
      enabled = true
    }
  }

  password_policy {
    minimum_length                   = 12
    require_lowercase                = true
    require_uppercase                = true
    require_numbers                  = true
    require_symbols                  = true
    temporary_password_validity_days = 7
  }

  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }

  admin_create_user_config {
    allow_admin_create_user_only = false
  }

  # The API takes the tenant and the roles ONLY from the verified token's
  # `custom:tenant_id` and `custom:roles` claims (tenant-claims.ts). Cognito
  # can only issue a custom claim the pool declares, so without these two
  # attributes a real user signs in with no tenant and every request is
  # refused. Terraform names them without the `custom:` prefix; Cognito adds it.
  schema {
    name                     = "tenant_id"
    attribute_data_type      = "String"
    developer_only_attribute = false
    mutable                  = true
    required                 = false
    string_attribute_constraints {
      min_length = 0
      max_length = 2048
    }
  }

  schema {
    name                     = "roles"
    attribute_data_type      = "String"
    developer_only_attribute = false
    mutable                  = true
    required                 = false
    string_attribute_constraints {
      min_length = 0
      max_length = 2048
    }
  }
}

resource "aws_cognito_user_pool_domain" "main" {
  domain       = local.cognito_domain_prefix
  user_pool_id = aws_cognito_user_pool.main.id
}

resource "aws_cognito_user_pool_client" "spa" {
  name         = "${local.name_prefix}-spa"
  user_pool_id = aws_cognito_user_pool.main.id

  # Public client: the SPA cannot keep a secret, so PKCE protects the code flow.
  generate_secret = false

  explicit_auth_flows = [
    "ALLOW_USER_SRP_AUTH",
    "ALLOW_REFRESH_TOKEN_AUTH",
  ]

  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email", "profile"]
  supported_identity_providers         = ["COGNITO"]

  # The OAuth callback lands on the API, not on the web app: the API is the
  # one that exchanges the code for tokens and creates the session, and it
  # then sends the browser to the web app's landing page.
  callback_urls = ["${local.api_public_base_url}/v1/auth/callback"]
  logout_urls   = ["${local.app_origin}/"]

  prevent_user_existence_errors = "ENABLED"
  enable_token_revocation       = true

  access_token_validity  = 1
  id_token_validity      = 1
  refresh_token_validity = 30

  token_validity_units {
    access_token  = "hours"
    id_token      = "hours"
    refresh_token = "days"
  }
}

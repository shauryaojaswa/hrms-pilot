# ---------------------------------------------------------------------------
# An OPTIONAL free HTTPS hostname in front of the load balancer.
#
# WHY IT EXISTS
#
# The session cookie is marked Secure whenever the API runs in production, and
# a browser DROPS a Secure cookie over plain HTTP. So the sign-in can only be
# exercised over HTTPS - and HTTPS needs a hostname a certificate is valid for.
#
# CloudFront's default certificate covers *.cloudfront.net and costs nothing at
# this scale, so a real HTTPS endpoint needs no domain purchase and no ACM
# certificate. It is OFF by default: in production the app is served on the
# client's own domain with the ALB's own certificate and the WAF stays on the
# ALB.
#
# WHAT CHANGES WHEN IT IS ON
#
#   * The app is served on ONE hostname (<id>.cloudfront.net), so the web app
#     and the API share it. The ALB splits them by path (alb.tf) and the cookie
#     is host-only (COOKIE_DOMAIN is empty). api.<domain> does not exist.
#   * The WAF is regional and attaches to the ALB, so the ALB's own DNS name
#     stays reachable without it. Acceptable for a TEST deployment, not for
#     client payroll data - which is why this is off by default.
#
# The hostname is assigned by AWS when the distribution is created, and the
# API's URLs, the cookie origin and the Cognito callback all contain it. So a
# CloudFront deployment takes two applies: one to create it and read the name,
# then domain_name / app_origin / api_public_base_url are set to that name for
# the full apply.
# ---------------------------------------------------------------------------

resource "aws_cloudfront_distribution" "app" {
  count = var.use_cloudfront ? 1 : 0

  enabled         = true
  is_ipv6_enabled = true
  comment         = "${local.name_prefix} app (test hostname, no custom domain)"

  origin {
    domain_name = aws_lb.app.dns_name
    origin_id   = "alb"

    custom_origin_config {
      http_port  = 80
      https_port = 443
      # The load balancer only has an HTTPS listener when a certificate is
      # configured; without one (the normal CloudFront test case) it speaks
      # HTTP and redirects nothing.
      origin_protocol_policy = local.https_enabled ? "https-only" : "http-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    target_origin_id = "alb"

    # A payroll application is not a cache of anything: every request goes to
    # the origin with its cookies, its headers, its query string and every
    # method, and nothing is stored at the edge. GET/HEAD are "cacheable"
    # methods only so the zero TTLs below are accepted; a TTL of 0 means the
    # edge never serves a stored response.
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD", "OPTIONS", "PUT", "PATCH", "POST", "DELETE"]
    cached_methods         = ["GET", "HEAD"]

    # Dynamic and empty by default: only created when var.viewer_ip_allowlist is set.
    dynamic "function_association" {
      for_each = length(var.viewer_ip_allowlist) > 0 ? [1] : []
      content {
        event_type   = "viewer-request"
        function_arn = aws_cloudfront_function.viewer_allowlist[0].arn
      }
    }

    forwarded_values {
      query_string = true
      headers      = ["*"]
      cookies {
        forward = "all"
      }
    }

    min_ttl     = 0
    default_ttl = 0
    max_ttl     = 0
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  aliases = var.cloudfront_aliases

  viewer_certificate {
    cloudfront_default_certificate = var.cloudfront_certificate_arn == ""
    acm_certificate_arn            = var.cloudfront_certificate_arn != "" ? var.cloudfront_certificate_arn : null
    ssl_support_method             = var.cloudfront_certificate_arn != "" ? "sni-only" : null
    minimum_protocol_version       = var.cloudfront_certificate_arn != "" ? "TLSv1.2_2021" : null
  }

  tags = {
    Name = "${local.name_prefix}-cloudfront"
  }
}

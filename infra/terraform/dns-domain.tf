# ---------------------------------------------------------------------------
# Production custom domain on AWS Route 53 + ACM on the ALB (opt-in).
#
# Default is OFF (`route53_manage_zone = false`), so CI validation and other
# environments create nothing here.
#
# When enabled for `hrlance.in`:
#   - Route 53 hosted zone for hrlance.in with native ALB Alias A/AAAA records
#     (Route 53 supports Alias on the zone apex; plain CNAME on apex is forbidden).
#   - ACM certificate in ap-south-1 (ALB's region) covering the apex,
#     api.<domain> and www.<domain>, validated by DNS CNAME records that
#     Terraform writes into the Route 53 zone.
#   - ALB listener rule sending www.<domain> to a 301 redirect onto the canonical
#     apex so links consolidate on one origin. API traffic to api.<domain>
#     matches the existing ALB catch-all rule to the API target group.
#   - Existing mail records (MX/SPF/DKIM from Google Workspace) are mirrored in
#     so delegating nameservers from Google Cloud DNS to Route 53 never breaks
#     inbound mail or DKIM signing.
#
# Nameserver delegation itself is a registrar setting only the domain owner can
# perform; `route53_nameservers` outputs the exact four nameservers to paste.
# ---------------------------------------------------------------------------

variable "route53_manage_zone" {
  description = "Create a Route 53 hosted zone and DNS-validated ACM certificate for domain_name."
  type        = bool
  default     = false
}

variable "preserve_mail_mx" {
  description = "Existing MX records (priority and host) preserved on the zone so mail is never lost on NS delegation."
  type = list(object({
    priority = number
    host     = string
  }))
  default = []
}

variable "preserve_apex_txt" {
  description = "Apex TXT records in Route 53 quoted form (e.g. \"\\\"v=spf1 ...\\\"\") preserved from the previous DNS host."
  type        = list(string)
  default     = []
}

variable "preserve_subdomain_txt" {
  description = "Subdomain TXT records (relative name such as google._domainkey to list of quoted Route 53 TXT strings) preserved from previous DNS."
  type        = map(list(string))
  default     = {}
}

resource "aws_route53_zone" "app" {
  count   = var.route53_manage_zone ? 1 : 0
  name    = var.domain_name
  comment = "Route 53 DNS zone for ${var.domain_name} - ${local.name_prefix}"

  tags = merge(local.tags, {
    Name = "${local.name_prefix}-zone"
  })
}

resource "aws_acm_certificate" "app" {
  count                     = var.route53_manage_zone ? 1 : 0
  domain_name               = var.domain_name
  subject_alternative_names = ["api.${var.domain_name}", "www.${var.domain_name}"]
  validation_method         = "DNS"

  lifecycle {
    create_before_destroy = true
  }

  tags = merge(local.tags, {
    Name = "${local.name_prefix}-domain-cert"
  })
}

# Three domain names are validated (apex, api., www.) so count = 3 is a static
# plan-time instance count; record names/values become known after cert creation.
resource "aws_route53_record" "acm_validation" {
  count   = var.route53_manage_zone ? 3 : 0
  zone_id = aws_route53_zone.app[0].zone_id
  name    = tolist(aws_acm_certificate.app[0].domain_validation_options)[count.index].resource_record_name
  type    = tolist(aws_acm_certificate.app[0].domain_validation_options)[count.index].resource_record_type
  ttl     = 60
  records = [tolist(aws_acm_certificate.app[0].domain_validation_options)[count.index].resource_record_value]
}

resource "aws_acm_certificate_validation" "app" {
  count                   = var.route53_manage_zone ? 1 : 0
  certificate_arn         = aws_acm_certificate.app[0].arn
  validation_record_fqdns = [for r in aws_route53_record.acm_validation : r.fqdn]
}

resource "aws_route53_record" "preserve_mx" {
  count   = var.route53_manage_zone && length(var.preserve_mail_mx) > 0 ? 1 : 0
  zone_id = aws_route53_zone.app[0].zone_id
  name    = var.domain_name
  type    = "MX"
  ttl     = 300
  records = [for m in var.preserve_mail_mx : "${m.priority} ${m.host}"]
}

resource "aws_route53_record" "preserve_apex_txt" {
  count   = var.route53_manage_zone && length(var.preserve_apex_txt) > 0 ? 1 : 0
  zone_id = aws_route53_zone.app[0].zone_id
  name    = var.domain_name
  type    = "TXT"
  ttl     = 300
  records = var.preserve_apex_txt
}

resource "aws_route53_record" "preserve_subdomain_txt" {
  for_each = var.route53_manage_zone ? var.preserve_subdomain_txt : {}

  zone_id = aws_route53_zone.app[0].zone_id
  name    = each.key
  type    = "TXT"
  ttl     = 300
  records = each.value
}

resource "aws_route53_record" "apex_a" {
  count   = var.route53_manage_zone ? 1 : 0
  zone_id = aws_route53_zone.app[0].zone_id
  name    = var.domain_name
  type    = "A"

  alias {
    name                   = local.cloudfront_primary ? aws_cloudfront_distribution.app[0].domain_name : aws_lb.app.dns_name
    zone_id                = local.cloudfront_primary ? "Z2FDTNDATAQYW2" : aws_lb.app.zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "apex_aaaa" {
  count   = var.route53_manage_zone ? 1 : 0
  zone_id = aws_route53_zone.app[0].zone_id
  name    = var.domain_name
  type    = "AAAA"

  alias {
    name                   = local.cloudfront_primary ? aws_cloudfront_distribution.app[0].domain_name : aws_lb.app.dns_name
    zone_id                = local.cloudfront_primary ? "Z2FDTNDATAQYW2" : aws_lb.app.zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "api_a" {
  count   = var.route53_manage_zone && !local.cloudfront_primary ? 1 : 0
  zone_id = aws_route53_zone.app[0].zone_id
  name    = "api.${var.domain_name}"
  type    = "A"

  alias {
    name                   = aws_lb.app.dns_name
    zone_id                = aws_lb.app.zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "api_aaaa" {
  count   = var.route53_manage_zone && !local.cloudfront_primary ? 1 : 0
  zone_id = aws_route53_zone.app[0].zone_id
  name    = "api.${var.domain_name}"
  type    = "AAAA"

  alias {
    name                   = aws_lb.app.dns_name
    zone_id                = aws_lb.app.zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "www_a" {
  count   = var.route53_manage_zone && !local.cloudfront_primary ? 1 : 0
  zone_id = aws_route53_zone.app[0].zone_id
  name    = "www.${var.domain_name}"
  type    = "A"

  alias {
    name                   = aws_lb.app.dns_name
    zone_id                = aws_lb.app.zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "www_aaaa" {
  count   = var.route53_manage_zone && !local.cloudfront_primary ? 1 : 0
  zone_id = aws_route53_zone.app[0].zone_id
  name    = "www.${var.domain_name}"
  type    = "AAAA"

  alias {
    name                   = aws_lb.app.dns_name
    zone_id                = aws_lb.app.zone_id
    evaluate_target_health = false
  }
}

resource "aws_lb_listener_rule" "web_www_redirect" {
  count        = local.https_enabled && var.route53_manage_zone ? 1 : 0
  listener_arn = aws_lb_listener.https[0].arn
  priority     = 45

  action {
    type = "redirect"
    redirect {
      protocol    = "HTTPS"
      port        = "443"
      host        = var.domain_name
      status_code = "HTTP_301"
    }
  }

  condition {
    host_header {
      values = ["www.${var.domain_name}"]
    }
  }
}

# Also answer API paths (/v1/*, /health) on the apex itself so single-host tools
# (deployed-check, health probes, direct API links) work on hrlance.in alongside
# api.hrlance.in. Runs before web host rule (priority 50).
resource "aws_lb_listener_rule" "api_paths_on_apex" {
  count        = local.https_enabled && var.route53_manage_zone ? 1 : 0
  listener_arn = aws_lb_listener.https[0].arn
  priority     = 30

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }

  condition {
    host_header {
      values = [var.domain_name]
    }
  }

  condition {
    path_pattern {
      values = ["/v1/*", "/health", "/health/*"]
    }
  }
}

output "route53_nameservers" {
  description = "The four Route 53 nameservers the owner pastes at the domain registrar."
  value       = var.route53_manage_zone ? aws_route53_zone.app[0].name_servers : []
}

output "route53_hosted_zone_id" {
  value = var.route53_manage_zone ? aws_route53_zone.app[0].zone_id : null
}

output "domain_acm_certificate_arn" {
  value = var.route53_manage_zone ? aws_acm_certificate.app[0].arn : null
}

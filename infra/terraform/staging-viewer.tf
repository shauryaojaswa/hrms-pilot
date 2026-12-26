# Optional viewer-IP allow-list at CloudFront (staging test host hardening).
#
# Default is an EMPTY list (var.viewer_ip_allowlist = []), which produces NO
# CloudFront Function and NO dynamic association on aws_cloudfront_distribution.app
# — so production plans with the default are byte-identical to before.
#
# Why at CloudFront and not the ALB security group: browsers connect to the
# CloudFront hostname, so the load balancer sees CloudFront's edge IPs, never the
# viewer's IP. CloudFront's viewer-request event carries event.viewer.ip, so a
# tiny function enforces the exact viewer IP allow-list (zero WAF cost, and within
# CloudFront's free monthly request tier for test traffic).

variable "viewer_ip_allowlist" {
  description = "Optional exact viewer IPs allowed through CloudFront (viewer-request 403 for everyone else). Empty disables the gate."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for ip in var.viewer_ip_allowlist : can(cidrhost("${ip}/32", 0)) || can(cidrhost("${ip}/128", 0))])
    error_message = "viewer_ip_allowlist entries must be bare IPv4 or IPv6 addresses (without a CIDR suffix)."
  }
}

resource "aws_cloudfront_function" "viewer_allowlist" {
  count   = length(var.viewer_ip_allowlist) > 0 ? 1 : 0
  name    = "${local.name_prefix}-viewer-allowlist"
  runtime = "cloudfront-js-2.0"
  comment = "Staging viewer IP allow-list (synthetic staging environment only)"
  publish = true

  code = <<-JS
function handler(event) {
  var allowed = ${jsonencode(var.viewer_ip_allowlist)};
  var ip = event.viewer.ip;
  if (allowed.indexOf(ip) === -1) {
    return {
      statusCode: 403,
      statusDescription: 'Forbidden',
      headers: { 'content-type': { value: 'text/plain' } },
      body: 'Forbidden: viewer IP is not on the staging allow-list.'
    };
  }
  return event;
}
JS
}

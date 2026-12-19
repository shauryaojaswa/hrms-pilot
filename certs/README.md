# The Amazon RDS CA bundle for ap-south-1.
#
# WHY IT IS IN THE REPOSITORY
#
# `pg` 8.23 changed what `sslmode=require` means: it now verifies the server's
# certificate chain against the trust store instead of accepting any chain.
# The deployed database is RDS, whose certificate is signed by Amazon's own
# root CA - and that root is NOT in Node's bundled Mozilla store. So the
# deployed migration task failed with:
#
#   Error: self-signed certificate in certificate chain
#   code: 'SELF_SIGNED_CERT_IN_CHAIN'
#
# The connection was encrypted the whole time; it was the VERIFICATION that
# had nowhere to find the root. The fix is to give Node the root, which is
# what this file is: the CA bundle AWS publishes for this region
# (https://truststore.pki.rds.amazonaws.com/ap-south-1/ap-south-1-bundle.pem),
# fetched on 19 Dec 2026.
#
# It contains three root CAs (RSA2048 G1, RSA4096 G1, ECC384 G1), all valid
# past 2060, so it does not need rotating for the pilot's lifetime. Refresh it
# from the URL above if AWS ever adds a new root for this region.
#
# HOW IT IS USED
#
# The connection string carries `sslrootcert=<this file>`, and the images copy
# the file to /etc/ssl/certs/. With a root CA present, `sslmode=require`
# verifies the chain (and, with the hostname in the certificate, the
# identity of the server) instead of merely encrypting the wire.
#
# It is a PUBLIC certificate. There is nothing secret in this file.

# Test files

Put real pool swim `.fit` files here; every file is run through all core tests.

Only commit **anonymized** files to a public repository: FIT files contain the
watch serial number, a user profile (age, weight, sex), heart rate and exact
timestamps. Anonymize with:

    node tools/anonymize.mjs in.fit test/fixtures/out.fit

`pool-25m-sample.fit` is such a file: a 25 m pool session with one missed turn,
timestamps moved to 2024-01-01 and a synthetic heart rate.

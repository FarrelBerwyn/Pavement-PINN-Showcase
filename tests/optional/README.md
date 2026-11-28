# Optional suites

`native-integrity-lab.lab.ts` exercises the Android native-integrity proof of concept in
`native-poc/integration-lab/`. That folder is not part of this repository (it is also excluded by
`.dockerignore`), so the suite is kept out of `npm test` and out of the typecheck. When the
`native-poc/` folder is present, run it with:

```bash
npx tsx --test tests/optional/native-integrity-lab.lab.ts
```

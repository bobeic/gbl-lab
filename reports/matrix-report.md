# Matchup matrix report

Generated 2026-12-01 by `npm run gen-matrix` from PvPoke commit `12ead6456d5c99af22695d1480afadf64a0ec6cb`.

- Meta size: 150
- Simulations: 202500
- Elapsed: 42.2 s
- Mirror mismatches (off by more than 1): 122

## Excluded (unsupported) before the meta was full

- aegislash_shield: UnsupportedPokemonError: aegislash_shield: form change (activate_charged -> aegislash_blade) is not modelled yet

## Mirror mismatches (first 20)

a's rating vs b at shields sa-sb, and b's rating vs a at sb-sa. These should add up to 1000 (999 after flooring).

| a | b | shields (a-b) | a rating | b rating |
|---|---|---|---|---|
| cramorant | cramorant | 0-0 | 511 | 511 |
| cramorant | cramorant | 0-1 | 492 | 757 |
| cramorant | cramorant | 0-2 | 246 | 757 |
| cramorant | cramorant | 2-2 | 654 | 654 |
| florges | florges | 0-1 | 422 | 604 |
| florges | florges | 0-2 | 304 | 722 |
| florges | florges | 1-2 | 427 | 600 |
| florges | florges | 2-2 | 563 | 563 |
| corsola_galarian | minior_core | 1-1 | 586 | 410 |
| corsola_galarian | minior_core | 2-1 | 859 | 136 |
| corsola_galarian | minior_core | 2-2 | 510 | 485 |
| clefable | clefable | 0-0 | 540 | 540 |
| clefable | clefable | 0-1 | 380 | 649 |
| clefable | clefable | 0-2 | 272 | 741 |
| clefable | clefable | 1-2 | 387 | 625 |
| clefable | minior_core | 0-1 | 387 | 756 |
| clefable | minior_core | 1-2 | 301 | 774 |
| clefable | minior_core | 2-1 | 561 | 558 |
| marowak_shadow | minior_core | 2-2 | 852 | 140 |
| sableye_shadow | sableye_shadow | 0-1 | 500 | 744 |

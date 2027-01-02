import { describe, expect, it } from 'vitest';
import { parseIdentifier, type IdentifierKind } from '../src/identifiers.js';

const KINDS: IdentifierKind[] = [
  'AADHAAR',
  'PAN',
  'UAN',
  'ESIC',
  'MOBILE',
  'IFSC',
  'BANK_ACCOUNT',
  'PF_ACCOUNT',
];

describe('identifiers: the empty cell', () => {
  const empties: Array<[string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ['an empty string', ''],
    ['a string of spaces', '   '],
  ];

  it.each(empties)('reads %s as EMPTY, with no code', (_label, cell) => {
    for (const kind of KINDS) {
      const parsed = parseIdentifier(kind, cell);
      expect(parsed.status).toBe('EMPTY');
      expect(parsed.value).toBeNull();
      expect(parsed.code).toBeNull();
    }
  });
});

describe('identifiers: the placeholder', () => {
  const placeholders = [
    '#N/A',
    '#VALUE!',
    '#REF!',
    '-',
    '--',
    'NA',
    'N/A',
    'nil',
    'null',
    'none',
    'not applicable',
    'no esic',
    'out of esic',
    '0',
    '00',
    '0000000000',
  ];

  it.each(placeholders)('reads %s as PLACEHOLDER', (text) => {
    const parsed = parseIdentifier('ESIC', text);
    expect(parsed.status).toBe('PLACEHOLDER');
    expect(parsed.code).toBe('IDENTIFIER_PLACEHOLDER');
    expect(parsed.value).toBeNull();
  });

  it('reads a placeholder whatever its case, and whatever its spaces', () => {
    expect(parseIdentifier('ESIC', '  No ESIC  ').status).toBe('PLACEHOLDER');
    expect(parseIdentifier('ESIC', 'Not Applicable').status).toBe('PLACEHOLDER');
    expect(parseIdentifier('ESIC', 'OUT OF ESIC').status).toBe('PLACEHOLDER');
  });

  it('reads "No ESIC" as a placeholder, not as an ESIC number of zeros', () => {
    const parsed = parseIdentifier('ESIC', 'No ESIC');
    expect(parsed.status).toBe('PLACEHOLDER');
    expect(parsed.code).toBe('IDENTIFIER_PLACEHOLDER');
    expect(parsed.value).toBeNull();
  });
});

describe('identifiers: read as text, never as numbers', () => {
  it('reads a number as the exact integer it holds', () => {
    const parsed = parseIdentifier('AADHAAR', 101477303893);
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe('101477303893');
    // Never in scientific notation.
    expect(parsed.value).not.toContain('e');
  });

  it('refuses a number with a fractional part', () => {
    const parsed = parseIdentifier('AADHAAR', 101477303893.5);
    expect(parsed.status).toBe('INVALID');
    expect(parsed.code).toBe('IDENTIFIER_NOT_TEXT');
    expect(parsed.value).toBeNull();
  });

  it('refuses a cell that holds neither text nor a number', () => {
    expect(parseIdentifier('PAN', true).code).toBe('IDENTIFIER_NOT_TEXT');
    expect(parseIdentifier('PAN', {}).code).toBe('IDENTIFIER_NOT_TEXT');
  });
});

describe('identifiers: AADHAAR', () => {
  it('reads twelve digits', () => {
    const parsed = parseIdentifier('AADHAAR', '123456789012');
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe('123456789012');
    expect(parsed.code).toBeNull();
  });

  it('reads twelve digits written with spaces and dashes', () => {
    expect(parseIdentifier('AADHAAR', '1234 5678 9012').value).toBe('123456789012');
    expect(parseIdentifier('AADHAAR', '1234-5678-9012').value).toBe('123456789012');
  });

  it('reports an eleven digit Aadhaar, and never pads it back', () => {
    const parsed = parseIdentifier('AADHAAR', '12345678901');
    expect(parsed.status).toBe('INVALID');
    expect(parsed.code).toBe('AADHAAR_LENGTH');
    expect(parsed.value).toBeNull();
  });

  it('reports an Aadhaar of any other length', () => {
    expect(parseIdentifier('AADHAAR', '1234567890123').code).toBe('AADHAAR_FORMAT');
    expect(parseIdentifier('AADHAAR', '1234567890').code).toBe('AADHAAR_FORMAT');
    expect(parseIdentifier('AADHAAR', '12345678901AB').code).toBe('AADHAAR_FORMAT');
  });
});

describe('identifiers: PAN', () => {
  it('reads five letters, four digits and a letter', () => {
    const parsed = parseIdentifier('PAN', 'ABCDE1234F');
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe('ABCDE1234F');
    expect(parsed.code).toBeNull();
  });

  it('reads a PAN written in lower case, or with spaces', () => {
    expect(parseIdentifier('PAN', 'abcde1234f').value).toBe('ABCDE1234F');
    expect(parseIdentifier('PAN', ' abcde 1234 f ').value).toBe('ABCDE1234F');
  });

  it('reports a PAN of any other shape', () => {
    expect(parseIdentifier('PAN', 'ABCDE1234').code).toBe('PAN_FORMAT');
    expect(parseIdentifier('PAN', 'ABCDE1234FG').code).toBe('PAN_FORMAT');
    expect(parseIdentifier('PAN', '12345ABCDE').code).toBe('PAN_FORMAT');
  });
});

describe('identifiers: UAN and ESIC', () => {
  it('reads a UAN of twelve digits', () => {
    const parsed = parseIdentifier('UAN', '123456789012');
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe('123456789012');
  });

  it('reports a UAN of any other length', () => {
    expect(parseIdentifier('UAN', '12345678901').code).toBe('UAN_FORMAT');
    expect(parseIdentifier('UAN', '1234567890123').code).toBe('UAN_FORMAT');
  });

  it('reads an ESIC number of ten digits', () => {
    const parsed = parseIdentifier('ESIC', '1234567890');
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe('1234567890');
  });

  it('reports an ESIC number of any other length', () => {
    expect(parseIdentifier('ESIC', '123456789').code).toBe('ESIC_FORMAT');
    expect(parseIdentifier('ESIC', '12345678901').code).toBe('ESIC_FORMAT');
  });
});

describe('identifiers: MOBILE', () => {
  it('reads ten digits that start with 6, 7, 8 or 9', () => {
    const parsed = parseIdentifier('MOBILE', '9876543210');
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe('9876543210');
    expect(parsed.code).toBeNull();
  });

  it('drops the +91 and the leading 0 an Indian number is written with', () => {
    expect(parseIdentifier('MOBILE', '+91 98765 43210').value).toBe('9876543210');
    expect(parseIdentifier('MOBILE', '+919876543210').value).toBe('9876543210');
    expect(parseIdentifier('MOBILE', '09876543210').value).toBe('9876543210');
    expect(parseIdentifier('MOBILE', '98765-43210').value).toBe('9876543210');
  });

  it('drops a bare 91 country prefix only when ten valid mobile digits follow', () => {
    for (const raw of ['91-9876543210', '91 98765 43210', 919876543210]) {
      expect(parseIdentifier('MOBILE', raw).value).toBe('9876543210');
    }
    // A 10-digit number merely starting with 91 is not a 91-prefixed number
    // (it is 12 digits as 91+10, so '91' cannot prefix 10 starting with 1).
    expect(parseIdentifier('MOBILE', '91-1234567890').status).toBe('INVALID');
    expect(parseIdentifier('MOBILE', '91987654321').status).toBe('INVALID'); // 11 digits
  });

  it('reports a number that is not a mobile number', () => {
    expect(parseIdentifier('MOBILE', '1234567890').code).toBe('MOBILE_FORMAT');
    expect(parseIdentifier('MOBILE', '987654321').code).toBe('MOBILE_FORMAT');
    expect(parseIdentifier('MOBILE', '98765432101').code).toBe('MOBILE_FORMAT');
  });
});

describe('identifiers: IFSC', () => {
  it('reads four letters, a zero and six letters or digits', () => {
    const parsed = parseIdentifier('IFSC', 'HDFC0001234');
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe('HDFC0001234');
    expect(parsed.code).toBeNull();
  });

  it('reads an IFSC written in lower case, or with spaces', () => {
    expect(parseIdentifier('IFSC', 'hdfc0001234').value).toBe('HDFC0001234');
    expect(parseIdentifier('IFSC', 'hdfc 0001234').value).toBe('HDFC0001234');
  });

  it('reports an IFSC of any other shape', () => {
    expect(parseIdentifier('IFSC', 'HDFC000123').code).toBe('IFSC_FORMAT');
    expect(parseIdentifier('IFSC', 'HDFC00012345').code).toBe('IFSC_FORMAT');
    expect(parseIdentifier('IFSC', 'HDF10001234').code).toBe('IFSC_FORMAT');
  });
});

describe('identifiers: BANK_ACCOUNT and PF_ACCOUNT', () => {
  it('reads a bank account of 6 to 25 digits', () => {
    const parsed = parseIdentifier('BANK_ACCOUNT', '123456789012');
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe('123456789012');
    expect(parseIdentifier('BANK_ACCOUNT', '123456').status).toBe('OK');
    expect(parseIdentifier('BANK_ACCOUNT', '1234567890123456789012345').status).toBe('OK');
  });

  it('reports a bank account of any other length', () => {
    expect(parseIdentifier('BANK_ACCOUNT', '12345').code).toBe('BANK_ACCOUNT_FORMAT');
    expect(parseIdentifier('BANK_ACCOUNT', '12345678901234567890123456').code).toBe(
      'BANK_ACCOUNT_FORMAT',
    );
    expect(parseIdentifier('BANK_ACCOUNT', '12345678901A').code).toBe('BANK_ACCOUNT_FORMAT');
  });

  it('reads a PF account of 5 to 30 letters or digits', () => {
    const parsed = parseIdentifier('PF_ACCOUNT', 'ABCDE1234F');
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe('ABCDE1234F');
    expect(parseIdentifier('PF_ACCOUNT', 'PF12345').status).toBe('OK');
  });

  it('reads an EPFO slash-separated PF account number by dropping its separators', () => {
    const parsed = parseIdentifier('PF_ACCOUNT', 'KN/BNG/12345/000/1234');
    expect(parsed.status).toBe('OK');
    expect(parsed.value).toBe('KNBNG123450001234');
  });

  it('reports a PF account of any other shape', () => {
    expect(parseIdentifier('PF_ACCOUNT', 'ABC').code).toBe('PF_ACCOUNT_FORMAT');
    expect(parseIdentifier('PF_ACCOUNT', 'ABC-DEF1234').code).toBe('PF_ACCOUNT_FORMAT');
    expect(parseIdentifier('PF_ACCOUNT', 'A'.repeat(31)).code).toBe('PF_ACCOUNT_FORMAT');
  });
});

describe('identifiers: the raw text never travels', () => {
  it('carries a fixed machine code and nothing else', () => {
    const cells: unknown[] = [
      '12345678901',
      'ABCDE1234F',
      'HDFC0001234',
      'No ESIC',
      '9876543210.5',
    ];
    for (const cell of cells) {
      const parsed = parseIdentifier('AADHAAR', cell);
      // The cell's own text is nowhere in the result.
      expect(JSON.stringify(parsed)).not.toContain(String(cell));
    }
  });
});

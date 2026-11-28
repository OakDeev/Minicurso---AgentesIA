function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

const editableFields = new Set(['name', 'description', 'priceCents', 'imageUrl', 'imageAlt', 'features', 'status']);

export function parseProductValue(key, value, { source }) {
  if (key !== 'priceCents' || !Number.isSafeInteger(value) || value < 0) return value;

  // O JSON.parse pode arredondar um valor fracionário para um inteiro seguro.
  const [coefficient, exponent = '0'] = source.split(/[eE]/);
  const [whole, fraction = ''] = coefficient.split('.');
  const decimalPlaces = fraction.length - Number(exponent);
  const digits = whole + fraction;
  return decimalPlaces > 0 && /[1-9]/.test(digits.slice(-decimalPlaces)) ? NaN : value;
}

export function validateProduct(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: ['invalid_product', 'Envie os dados do produto em JSON com até 64 KB.'] };
  }

  const name = text(input.name);
  if (!name) return { error: ['invalid_name', 'Informe o nome do produto.'] };

  const description = text(input.description);
  if (!description) return { error: ['invalid_description', 'Informe a descrição detalhada do produto.'] };

  const priceCents = input.priceCents ?? null;
  if (priceCents !== null && (!Number.isSafeInteger(priceCents) || priceCents < 0)) {
    return { error: ['invalid_price', 'Informe um preço não negativo em centavos inteiros.'] };
  }

  const imageUrl = text(input.imageUrl);
  const imageAlt = text(input.imageAlt);
  if ((input.imageUrl != null && typeof input.imageUrl !== 'string')
    || ((imageUrl || imageAlt) && (!/^https:\/\/[^/\s?#\\]+[^\s\\]*$/i.test(imageUrl) || !URL.canParse(imageUrl)))) {
    return { error: ['invalid_image_url', 'Informe um endereço HTTPS válido para a imagem.'] };
  }
  if ((input.imageAlt != null && typeof input.imageAlt !== 'string') || (imageUrl && !imageAlt)) {
    return { error: ['invalid_image_alt', 'Descreva a imagem no campo Texto alternativo.'] };
  }

  if (input.features != null && typeof input.features !== 'string') {
    return { error: ['invalid_features', 'Informe as características como texto.'] };
  }

  return {
    product: { name, description, priceCents, imageUrl: imageUrl || null, imageAlt: imageAlt || null, features: text(input.features) || null },
  };
}

export function validateProductPatch(input, current) {
  const fields = input && typeof input === 'object' && !Array.isArray(input) ? Object.keys(input) : [];
  if (!fields.length || fields.some((field) => !editableFields.has(field))) {
    return { error: ['invalid_product', 'Informe pelo menos um campo editável do produto.'] };
  }
  const status = Object.hasOwn(input, 'status') ? input.status : current.status;
  if (status !== 'ativo' && status !== 'inativo') {
    return { error: ['invalid_status', 'Informe um estado de produto válido.'] };
  }

  const { error, product } = validateProduct({ ...current, ...input });
  return error ? { error } : { product: { ...product, status } };
}

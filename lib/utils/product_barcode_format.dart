/// Formats readable product identifiers for Code 128 labels.
class ProductBarcodeFormat {
  ProductBarcodeFormat._();

  static const defaultPrefix = 'exm';

  static bool isValidPrefix(String prefix) =>
      RegExp(r'^[A-Za-z0-9]{1,24}$').hasMatch(prefix);

  static String format(String prefix, int sequence) {
    if (!isValidPrefix(prefix) || sequence < 1) {
      throw ArgumentError('Use an alphanumeric prefix and a positive number.');
    }
    return '$prefix-${sequence.toString().padLeft(6, '0')}';
  }
}

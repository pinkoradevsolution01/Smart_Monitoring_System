import 'package:flutter_test/flutter_test.dart';
import 'package:smart_monitoring_system/utils/product_barcode_format.dart';

void main() {
  test('formats default and custom prefixes with continuing numbers', () {
    expect(ProductBarcodeFormat.format(ProductBarcodeFormat.defaultPrefix, 1), 'exm-000001');
    expect(ProductBarcodeFormat.format('FLR', 2), 'FLR-000002');
    expect(ProductBarcodeFormat.format('FLR', 1000000), 'FLR-1000000');
  });

  test('rejects invalid prefixes and sequence numbers', () {
    expect(() => ProductBarcodeFormat.format('FLR-', 1), throwsArgumentError);
    expect(() => ProductBarcodeFormat.format('', 1), throwsArgumentError);
    expect(() => ProductBarcodeFormat.format('FLR', 0), throwsArgumentError);
  });
}

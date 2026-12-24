import 'package:flutter_test/flutter_test.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';
import 'package:smart_monitoring_system/models/product.dart';
import 'package:smart_monitoring_system/services/database_service_io.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();
  test('archived product stays hidden after restore while history remains', () async {
    final db = await databaseFactoryFfi.openDatabase(inMemoryDatabasePath);
    DatabaseService.setDatabaseForTesting(db);
    final service = DatabaseService();
    final product = Product(id: 7, barcode: 'sku-7', name: 'Product', buyingPrice: 1, sellingPrice: 2, quantity: 3, reorderLevel: 5, category: 'Test', createdAt: DateTime(2026));
    final columns = product.toMap().keys.where((key) => key != 'id').map((key) => '"$key"').join(', ');
    await db.execute('CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, $columns)');
    try {
      await db.insert('products', product.toMap());
      await service.applyArchivedProducts([7]);
      expect(await service.getAllProducts(), isEmpty);
      expect(await service.getProductByBarcode('sku-7'), isNull);
      expect((await service.getProductById(7))?.name, 'Product');
      await service.mergeSyncedProduct(product);
      expect(await service.getAllProducts(), isEmpty);
      await service.applyArchivedProducts([99]);
      final next = await db.insert('products', Product(barcode: 'new', name: 'New', buyingPrice: 1, sellingPrice: 2, quantity: 1, reorderLevel: 0, category: 'Test', createdAt: DateTime(2026)).toMap()..remove('id'));
      expect(next, greaterThan(99));
    } finally {
      DatabaseService.setDatabaseForTesting(null);
      await db.close();
    }
  });
}

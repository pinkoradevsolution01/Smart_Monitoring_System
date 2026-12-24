import 'package:get_it/get_it.dart';
import '../models/user.dart';
import 'backend_api_service.dart';
import 'supabase_sync_service.dart';
import 'user_service.dart';

/// Recover only an existing, server-verified owner; never register a new one.
class OwnerRecoveryService {
  Future<User?> recover() async {
    final response = await ApiClient().getJson('auth/google/existing-owner');
    if (response is! Map || response['success'] != true) {
      throw StateError('Could not verify the owner account.');
    }
    if (response['registered'] == false) return null;
    final data = response['user'];
    if (data is! Map || data['id'] == null || data['email'] == null || data['businessId'] == null) {
      throw StateError('The owner account information is incomplete.');
    }
    final users = GetIt.I<UserService>();
    final email = data['email'].toString();
    if (users.getUsersByRoleIncludingInactive(UserRole.owner).any((u) => u.email.toLowerCase() != email.toLowerCase())) {
      throw StateError('A different owner is already registered on this device.');
    }
    final owner = User(id: data['id'].toString(), name: (data['fullName'] ?? email).toString(), email: email, password: '', contactNumber: data['contactNumber']?.toString(), role: UserRole.owner, businessId: data['businessId'].toString(), createdAt: DateTime.now(), isActive: true, authMethod: 'google');
    await GetIt.I<SupabaseSyncService>().initializeBusiness(businessName: owner.name, ownerEmail: owner.email, existingBusinessId: owner.businessId);
    if (!await users.addUser(owner, queueCloudSync: false)) {
      throw StateError('Could not store the verified owner on this device.');
    }
    return owner;
  }
}

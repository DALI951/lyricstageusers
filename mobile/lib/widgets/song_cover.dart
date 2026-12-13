import 'dart:io';
import 'package:flutter/material.dart';
import '../models/song.dart';
import '../services/library_repo.dart';

class SongCover extends StatelessWidget {
  final SongRecord song;
  final LibraryRepository repo;
  final double size;
  final double radius;

  const SongCover({
    super.key,
    required this.song,
    required this.repo,
    this.size = 52,
    this.radius = 11,
  });

  @override
  Widget build(BuildContext context) {
    final File? localFile = repo.getCoverFile(song);
    final pal = song.palette;
    final letters = song.title
        .split(RegExp(r'\s+'))
        .where((w) => w.isNotEmpty)
        .take(2)
        .map((w) => w[0].toUpperCase())
        .join();

    Widget fallback() => Container(
          width: size,
          height: size,
          decoration: BoxDecoration(
            gradient: LinearGradient(
              begin: Alignment.topLeft,
              end: Alignment.bottomRight,
              colors: [pal.orb1.withValues(alpha: 0.85), pal.bgDeep],
            ),
          ),
          alignment: Alignment.center,
          child: Text(
            letters.isEmpty ? '♪' : letters,
            style: TextStyle(
              color: Colors.white,
              fontWeight: FontWeight.w800,
              fontSize: size * 0.34,
            ),
          ),
        );

    Widget img;
    if (localFile != null) {
      img = Image.file(
        localFile,
        width: size,
        height: size,
        fit: BoxFit.cover,
        errorBuilder: (_, __, ___) => fallback(),
      );
    } else if (song.bestRemoteCover.isNotEmpty) {
      img = Image.network(
        song.bestRemoteCover,
        width: size,
        height: size,
        fit: BoxFit.cover,
        errorBuilder: (_, __, ___) => fallback(),
      );
    } else {
      img = fallback();
    }

    return ClipRRect(
      borderRadius: BorderRadius.circular(radius),
      child: SizedBox(width: size, height: size, child: img),
    );
  }
}

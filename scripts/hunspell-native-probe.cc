// Test-only reference runner. The harness supplies words without tabs/newlines.
#include <cstdio>
#include "hunspell.h"

int main(int argc, char** argv) {
  if (argc < 4) {
    std::fputs("Usage: hunspell-native-probe AFF DIC WORD ...\n", stderr);
    return 2;
  }
  auto* checker = Hunspell_create(argv[1], argv[2]);
  if (!checker) return 1;
  for (int i = 3; i < argc; ++i) {
    const bool correct = Hunspell_spell(checker, argv[i]) != 0;
    std::putchar(correct ? '1' : '0');
    if (!correct) {
      char** list = nullptr;
      const int count = Hunspell_suggest(checker, &list, argv[i]);
      for (int j = 0; j < count; ++j) std::printf("\t%s", list[j]);
      if (count > 0) Hunspell_free_list(checker, &list, count);
    }
    std::putchar('\n');
  }
  Hunspell_destroy(checker);
}

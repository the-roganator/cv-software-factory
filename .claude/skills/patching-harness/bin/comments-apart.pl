#!/usr/bin/perl
# A file a revert left in conflict (applies.sh), settled in place where main's side changed comments alone and the
# revert's changed none: main's comments, with the revert's lines of code in the places the old ones had. Anything
# else exits 1 and leaves the file as it was. It reads git's diff3 markers, and takes a line that begins with `#`, or a
# blank one, as a comment, so it settles only files that write comments so.
use strict;
use warnings;
my ($file) = @ARGV;
exit 1 unless $file =~ m{(?:^|/)(?:Dockerfile[^/]*|Makefile|[^/]+\.(?:ya?ml|toml|sh))$} && $file !~ m{(?:^|/)pnpm-lock\.yaml$};
open my $in, '<', $file or exit 1;
my $text = do { local $/; <$in> };
close $in;
my $comment = qr/^\s*(?:#|$)/;
sub settled {
  my ($ours, $base, $theirs) = map { [split /^/, $_] } @_;
  my @code = map { [grep { !/$comment/ } @$_] } ($ours, $base, $theirs);
  my @said = map { join '', grep { /$comment/ } @$_ } ($base, $theirs);
  exit 1 unless "@{$code[0]}" eq "@{$code[1]}" && @{$code[2]} == @{$code[1]} && $said[0] eq $said[1];
  return join '', map { /$comment/ ? $_ : shift @{$code[2]} } @$ours;
}
my $conflicts = $text =~ s{^<<<<<<< [^\n]*\n(.*?)^\|\|\|\|\|\|\| [^\n]*\n(.*?)^=======\n(.*?)^>>>>>>> [^\n]*\n}{settled($1, $2, $3)}gmse;
exit 1 if !$conflicts || $text =~ /^(?:<{7}|\|{7}|>{7}) /m;
open my $out, '>', $file or exit 1;
print $out $text;
close $out or exit 1;
